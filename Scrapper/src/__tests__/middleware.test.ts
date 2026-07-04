/**
 * Tests del middleware HTTP transversal (middleware.ts): back-pressure y
 * coalescing. Sin DB — se montan sobre apps Express mínimas con handlers
 * controlables, y se ejercitan con supertest de forma determinista (sin
 * depender de timers).
 */
import { describe, it, expect } from "vitest";
import express from "express";
import request from "supertest";
import { crearLimitador, cacheBusquedaMw } from "../middleware";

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
});
