/**
 * Tests de los TOPES configurables de las tres caches del API (Task 5 del
 * plan de cobertura): el rate-limit-por-IP, la caché de respuestas de
 * búsqueda (middleware.ts) y la caché de detalle de ley (server-comun.ts)
 * descartan la entrada más vieja cuando se pasan de tamaño — antes esa rama
 * de eviction no tenía forma de dispararse en los tests porque el tope
 * (5000/1000/2000) es mucho más grande que cualquier fixture razonable.
 * Ahora los tres topes se leen de env (RATE_LIMIT_LIMPIEZA_CADA,
 * CACHE_BUSQUEDA_MAX, CACHE_LEY_MAX) — acá se fijan en 2 con `vi.hoisted`
 * para poder disparar la eviction con solo 3 entradas.
 *
 * Archivo aparte porque las tres son constantes de módulo: se fijan ANTES
 * de que se evalúe cualquier import, y todo lo de api/ se importa
 * dinámicamente en beforeAll (mismo patrón que api.alias-fragmento.int.test.ts).
 */
import { describe, it, beforeAll, afterAll, expect, vi } from "vitest";
import express from "express";
import request from "supertest";
import { pool } from "../comun/db";
import { ejecutarMigraciones } from "../comun/migrations";

vi.hoisted(() => {
  process.env.RATE_LIMIT_LIMPIEZA_CADA = "2";
  process.env.CACHE_BUSQUEDA_MAX = "2";
  process.env.CACHE_LEY_MAX = "2";
});

const HAY_DB = !!process.env.TEST_DATABASE_URL;
const suite = HAY_DB ? describe : describe.skip;

suite("Topes configurables de cache (Task 5)", () => {
  let crearRateLimitPorIp: typeof import("../api/middleware").crearRateLimitPorIp;
  let cacheBusquedaMw: typeof import("../api/middleware").cacheBusquedaMw;
  let leyCacheGet: typeof import("../api/server-comun").leyCacheGet;
  let leyCacheSet: typeof import("../api/server-comun").leyCacheSet;

  beforeAll(async () => {
    await ejecutarMigraciones();
    ({ crearRateLimitPorIp, cacheBusquedaMw } = await import("../api/middleware.js"));
    ({ leyCacheGet, leyCacheSet } = await import("../api/server-comun.js"));
  });

  afterAll(async () => {
    await pool.end();
  });

  it("crearRateLimitPorIp: barre entradas vencidas al superar RATE_LIMIT_LIMPIEZA_CADA (middleware.ts:64-67)", async () => {
    // Ventana MUY corta: para cuando llega la 3ª IP, las entradas de las dos
    // anteriores ya vencieron, así que el barrido (tamaño > 2) las encuentra
    // vencidas y las borra sin error.
    const app = express();
    app.use(crearRateLimitPorIp(100, 5));
    app.get("/x", (_req, res) => res.json({ ok: true }));

    const r1 = await request(app).get("/x").set("CF-Connecting-IP", "10.0.0.1");
    expect(r1.status).toBe(200);
    await new Promise(r => setTimeout(r, 15));

    const r2 = await request(app).get("/x").set("CF-Connecting-IP", "10.0.0.2");
    expect(r2.status).toBe(200);
    await new Promise(r => setTimeout(r, 15));

    // 3ª IP distinta: contadores.size pasa a 3 > LIMPIEZA_CADA (2) → dispara
    // el barrido de entradas vencidas (10.0.0.1 y 10.0.0.2 ya vencieron).
    const r3 = await request(app).get("/x").set("CF-Connecting-IP", "10.0.0.3");
    expect(r3.status).toBe(200);

    // La primera IP, tras el barrido, arranca de nuevo con el contador en 1
    // (su entrada vieja fue borrada) — probamos que sigue pudiendo pegarle
    // sin que arrastre estado corrupto del barrido.
    const r4 = await request(app).get("/x").set("CF-Connecting-IP", "10.0.0.1");
    expect(r4.status).toBe(200);
  });

  it("cacheBusquedaMw: descarta la entrada más vieja al superar CACHE_BUSQUEDA_MAX (middleware.ts:137-138)", async () => {
    const app = express();
    app.use(cacheBusquedaMw);
    app.get("/q", (req, res) => res.json({ q: req.query.q }));

    const r1 = await request(app).get("/q?q=uno");
    expect(r1.headers["x-cache"]).toBe("MISS");
    const r2 = await request(app).get("/q?q=dos");
    expect(r2.headers["x-cache"]).toBe("MISS");
    // 3ª búsqueda distinta: cacheBusqueda.size pasa a 3 > CACHE_BUSQUEDA_MAX (2)
    // → se descarta la entrada más vieja (la de "uno").
    const r3 = await request(app).get("/q?q=tres");
    expect(r3.headers["x-cache"]).toBe("MISS");

    // La primera búsqueda ya no está en cache: vuelve a ser MISS (recomputada),
    // no HIT.
    const r1otravez = await request(app).get("/q?q=uno");
    expect(r1otravez.headers["x-cache"]).toBe("MISS");

    // La más reciente (tercera) sí sigue en cache.
    const r3otravez = await request(app).get("/q?q=tres");
    expect(r3otravez.headers["x-cache"]).toBe("HIT");
  });

  it("leyCacheSet: descarta la entrada más vieja al superar CACHE_LEY_MAX (server-comun.ts:69-70)", () => {
    leyCacheSet("ley-uno", { titulo: "Ley Uno" });
    leyCacheSet("ley-dos", { titulo: "Ley Dos" });
    // 3ª: cacheLey.size pasa a 3 > CACHE_LEY_MAX (2) → se descarta "ley-uno".
    leyCacheSet("ley-tres", { titulo: "Ley Tres" });

    expect(leyCacheGet("ley-uno")).toBeUndefined();
    expect(leyCacheGet("ley-dos")).toEqual({ titulo: "Ley Dos" });
    expect(leyCacheGet("ley-tres")).toEqual({ titulo: "Ley Tres" });
  });
});
