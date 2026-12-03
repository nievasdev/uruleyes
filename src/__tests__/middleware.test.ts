/**
 * Tests del middleware HTTP transversal (middleware.ts): back-pressure y
 * coalescing. Sin DB — se montan sobre apps Express mínimas con handlers
 * controlables, y se ejercitan con supertest de forma determinista (sin
 * depender de timers).
 */
import { describe, it, expect } from "vitest";
import { EventEmitter } from "node:events";
import express from "express";
import request from "supertest";
import { crearLimitador, crearRateLimitPorIp, cacheBusquedaMw, crearVerificadorSecretCliente } from "../api/middleware";

/** Promesa con resolver expuesto (para abrir/cerrar handlers a voluntad). */
function diferida<T = void>() {
  let resolver!: (v: T) => void;
  const promesa = new Promise<T>((r) => { resolver = r; });
  return { promesa, resolver };
}

describe("crearLimitador (back-pressure)", () => {
  it("responde 503 + Retry-After cuando se supera el cupo en vuelo, y libera al terminar", async () => {
    const primeraEntro = diferida();
    const soltar = diferida();

    const app = express();
    app.use(crearLimitador(1)); // tope = 1 request en vuelo
    app.get("/lento", async (_req, res) => {
      primeraEntro.resolver(); // avisa que el handler arrancó (slot ocupado)
      await soltar.promesa;     // se queda colgado hasta que lo soltemos
      res.json({ ok: true });
    });

    // Primera: ocupa el único slot y se queda en vuelo. (.then dispara el envío;
    // supertest no manda la request hasta que se la espera o se le encadena .then).
    const p1 = request(app).get("/lento").then((r) => r);
    await primeraEntro.promesa; // ahora el slot está ocupado con certeza

    // Segunda concurrente: no hay cupo → 503 inmediato.
    const r2 = await request(app).get("/lento");
    expect(r2.status).toBe(503);
    expect(r2.headers["retry-after"]).toBe("1");
    expect(r2.body.error).toBeTruthy();

    // Soltamos la primera: completa 200 y libera el slot.
    soltar.resolver();
    const r1 = await p1;
    expect(r1.status).toBe(200);

    // Con el slot libre, una nueva request vuelve a pasar.
    const r3 = await request(app).get("/lento");
    expect(r3.status).toBe(200);
  });
});

describe("crearRateLimitPorIp", () => {
  it("bloquea con 429 + Retry-After tras superar el tope, y no afecta a otra IP", async () => {
    const app = express();
    app.use(crearRateLimitPorIp(2, 60_000));
    app.get("/x", (_req, res) => res.json({ ok: true }));

    const ipA = "1.2.3.4";
    const r1 = await request(app).get("/x").set("CF-Connecting-IP", ipA);
    const r2 = await request(app).get("/x").set("CF-Connecting-IP", ipA);
    const r3 = await request(app).get("/x").set("CF-Connecting-IP", ipA);

    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(r3.status).toBe(429);
    expect(r3.headers["retry-after"]).toBeTruthy();

    // Otra IP tiene su propio cupo, no se ve afectada por la anterior.
    const otraIp = await request(app).get("/x").set("CF-Connecting-IP", "5.6.7.8");
    expect(otraIp.status).toBe(200);
  });

  it("reinicia el cupo pasada la ventana", async () => {
    const app = express();
    app.use(crearRateLimitPorIp(1, 50));
    app.get("/x", (_req, res) => res.json({ ok: true }));

    const ip = "9.9.9.9";
    expect((await request(app).get("/x").set("CF-Connecting-IP", ip)).status).toBe(200);
    expect((await request(app).get("/x").set("CF-Connecting-IP", ip)).status).toBe(429);

    await new Promise((r) => setTimeout(r, 60));
    expect((await request(app).get("/x").set("CF-Connecting-IP", ip)).status).toBe(200);
  });

  it("sin CF-Connecting-IP y sin req.ip (llamada directa): cae a 'desconocida' y no explota (middleware.ts:59)", () => {
    // Un request HTTP real siempre trae req.ip (viene del socket) — para
    // ejercitar el fallback final del encadenado de `??` hay que invocar el
    // middleware directo con un req mínimo que no tenga NI el header NI
    // `.ip`, algo que supertest no puede producir.
    const mw = crearRateLimitPorIp(5, 60_000);
    const req = { headers: {} } as unknown as Parameters<typeof mw>[0];
    let siguio = false;
    const res = { set: () => {}, status: () => res, json: () => {} } as unknown as Parameters<typeof mw>[1];
    mw(req, res, () => { siguio = true; });
    expect(siguio).toBe(true);
  });
});

describe("cacheBusquedaMw (caché + coalescing)", () => {
  it("coalescing: requests idénticas concurrentes comparten UN cómputo (MISS + COALESCED), luego HIT", async () => {
    const primeraEntro = diferida();
    const segundaEnPipeline = diferida();
    const soltar = diferida();
    let computos = 0;
    let vistas = 0;

    const app = express();
    // Contador previo: nos da una señal determinista de cuándo la 2ª request
    // ya atravesó el pipeline (y por ende cacheBusquedaMw la coaleció).
    app.use((_req, _res, next) => { vistas++; if (vistas === 2) segundaEnPipeline.resolver(); next(); });
    app.use(cacheBusquedaMw);
    app.get("/q", async (_req, res) => {
      computos++;
      primeraEntro.resolver();
      await soltar.promesa;
      res.json({ n: computos });
    });

    const url = "/q?term=despido-coalesce";
    const p1 = request(app).get(url).then((r) => r); // .then dispara el envío
    await primeraEntro.promesa;     // la 1ª está en el handler; en-vuelo registrado

    const p2 = request(app).get(url).then((r) => r);
    await segundaEnPipeline.promesa; // la 2ª ya pasó por cacheBusquedaMw → coalescida

    soltar.resolver();              // la 1ª resuelve y publica el resultado
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(computos).toBe(1); // el handler corrió UNA sola vez
    expect(r1.body).toEqual(r2.body);
    // Una es MISS (la que computó) y la otra COALESCED.
    expect([r1.headers["x-cache"], r2.headers["x-cache"]].sort()).toEqual(["COALESCED", "MISS"]);

    // Tercera idéntica, ya terminada la primera: se sirve de caché (HIT).
    const r3 = await request(app).get(url);
    expect(r3.headers["x-cache"]).toBe("HIT");
    expect(computos).toBe(1); // no recomputó
  });

  it("no cachea respuestas que no son 200", async () => {
    const app = express();
    app.use(cacheBusquedaMw);
    app.get("/err", (_req, res) => { res.status(400).json({ error: "mal" }); });

    const url = "/err?x=1";
    const a = await request(app).get(url);
    expect(a.status).toBe(400);
    const b = await request(app).get(url);
    expect(b.status).toBe(400);
    expect(b.headers["x-cache"]).not.toBe("HIT"); // un 400 no se sirve de caché
  });

  it("el cierre del socket ANTES de terminar limpia el registro en-vuelo (middleware.ts:154)", () => {
    // Llamada directa (sin supertest/socket real) para poder emitir 'close'
    // a voluntad ANTES de que el handler llegue a responder — reproduce un
    // cliente que aborta a mitad de una búsqueda en curso.
    const req = { originalUrl: "/q?cerrado=1" } as unknown as Parameters<typeof cacheBusquedaMw>[0];
    let siguio = false;
    const res = Object.assign(new EventEmitter(), {
      statusCode: 200,
      set: () => {},
      json: () => {},
    }) as unknown as Parameters<typeof cacheBusquedaMw>[1];

    cacheBusquedaMw(req, res, () => { siguio = true; });
    expect(siguio).toBe(true);

    // El socket cierra mientras la request sigue "en vuelo" (nunca se llamó
    // res.json): dispara la rama que borra el registro y rechaza la promesa
    // compartida. No debe tirar (unhandledRejection) ni explotar.
    expect(() => (res as unknown as EventEmitter).emit("close")).not.toThrow();
  });
});

describe("crearVerificadorSecretCliente (deterrente, no auth de usuarios)", () => {
  function appCon(secret: string | undefined) {
    const app = express();
    app.use(crearVerificadorSecretCliente(secret));
    app.get("/health", (_req, res) => res.json({ ok: true }));
    app.get("/api/leyes", (_req, res) => res.json({ ok: true }));
    app.get("/api/admin/busquedas", (_req, res) => res.json({ ok: true }));
    app.options("/api/leyes", (_req, res) => res.status(204).end());
    return app;
  }

  it("sin secret configurado (undefined) deja pasar todo, sin header", async () => {
    const app = appCon(undefined);
    const r = await request(app).get("/api/leyes");
    expect(r.status).toBe(200);
  });

  it("sin secret configurado (string vacío) deja pasar todo, sin header", async () => {
    const app = appCon("");
    const r = await request(app).get("/api/leyes");
    expect(r.status).toBe(200);
  });

  it("con secret: header correcto pasa", async () => {
    const app = appCon("el-secreto");
    const r = await request(app).get("/api/leyes").set("X-Client-Secret", "el-secreto");
    expect(r.status).toBe(200);
  });

  it("con secret: header incorrecto → 401", async () => {
    const app = appCon("el-secreto");
    const r = await request(app).get("/api/leyes").set("X-Client-Secret", "otro-valor");
    expect(r.status).toBe(401);
  });

  it("con secret: header ausente → 401", async () => {
    const app = appCon("el-secreto");
    const r = await request(app).get("/api/leyes");
    expect(r.status).toBe(401);
  });

  it("con secret: header de largo distinto → 401 sin excepción (timingSafeEqual)", async () => {
    const app = appCon("el-secreto-largo");
    const r = await request(app).get("/api/leyes").set("X-Client-Secret", "corto");
    expect(r.status).toBe(401);
  });

  it("/health pasa sin header aunque haya secret configurado", async () => {
    const app = appCon("el-secreto");
    const r = await request(app).get("/health");
    expect(r.status).toBe(200);
  });

  it("/api/admin/* pasa sin header aunque haya secret configurado", async () => {
    const app = appCon("el-secreto");
    const r = await request(app).get("/api/admin/busquedas");
    expect(r.status).toBe(200);
  });

  it("OPTIONS pasa sin header aunque haya secret configurado", async () => {
    const app = appCon("el-secreto");
    const r = await request(app).options("/api/leyes");
    expect(r.status).toBe(204);
  });

  it("el 401 lleva Cache-Control: no-store y body { error: 'No autorizado' }", async () => {
    const app = appCon("el-secreto");
    const r = await request(app).get("/api/leyes");
    expect(r.status).toBe(401);
    expect(r.headers["cache-control"]).toBe("no-store");
    expect(r.body).toEqual({ error: "No autorizado" });
  });
});
