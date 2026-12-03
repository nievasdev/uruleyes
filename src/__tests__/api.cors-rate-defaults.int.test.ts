/**
 * Test de INTEGRACIÓN de dos perillas de server.ts que son constante de
 * módulo (leídas UNA sola vez al importar) y que ningún otro archivo de test
 * ejercita en su valor "real" (siempre corren con el env que ya trae
 * vitest.int.config.ts):
 *
 *  - CORS_ORIGIN: sin ella, `cors({ origin: true })` refleja cualquier
 *    origen — ningún test la setea, así que el `?.trim()` y el brazo
 *    "restringido" del ternario (`corsOrigin ? ... : true`) nunca corrieron.
 *  - MAX_BUSQUEDAS_POR_MINUTO: vitest.int.config.ts la fija en "300" para
 *    TODOS los archivos de test (así las suites con muchas búsquedas no
 *    chocan contra el límite) — el fallback `?? "30"` (cuando la env var NO
 *    está seteada) nunca se ejercitó.
 *
 * Archivo aparte porque ambas son constantes de módulo: se fijan con
 * `vi.hoisted` ANTES de que se evalúe cualquier import, y `crearApp` se
 * importa dinámicamente en `beforeAll` (mismo patrón que
 * api.perillas.int.test.ts / api.arranque.int.test.ts). PORT se fija en "0"
 * para no pisar un puerto real (no se necesita acá porque no se llama a
 * iniciarServidor(), pero mantiene el patrón consistente si algo cambia).
 */
import { describe, it, beforeAll, afterAll, expect, vi } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { pool } from "../comun/db";
import { ejecutarMigraciones } from "../comun/migrations";

const HAY_DB = !!process.env.TEST_DATABASE_URL;
const suite = HAY_DB ? describe : describe.skip;

vi.hoisted(() => {
  process.env.CORS_ORIGIN = "https://permitido.example, https://tambien-permitido.example";
  // vitest.int.config.ts fija esto en "300" para todos los archivos — acá
  // se borra ANTES del import para que server.ts caiga al default real (30).
  delete process.env.MAX_BUSQUEDAS_POR_MINUTO;
});

suite("Perillas de módulo sin ejercitar: CORS_ORIGIN y default de MAX_BUSQUEDAS_POR_MINUTO", () => {
  let app: Express;

  beforeAll(async () => {
    await ejecutarMigraciones();
    const { crearApp } = await import("../api/server.js");
    app = crearApp();
  });

  afterAll(async () => {
    await pool.end();
  });

  it("CORS_ORIGIN seteada: un origen de la lista recibe Access-Control-Allow-Origin con ESE origen (server.ts:43,46)", async () => {
    const r = await request(app).get("/health").set("Origin", "https://permitido.example");
    expect(r.status).toBe(200);
    expect(r.headers["access-control-allow-origin"]).toBe("https://permitido.example");
  });

  it("CORS_ORIGIN seteada: un origen FUERA de la lista no recibe el header (a diferencia del default origin:true, que refleja cualquiera)", async () => {
    const r = await request(app).get("/health").set("Origin", "https://no-deberia-pasar.example");
    expect(r.status).toBe(200);
    expect(r.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("sin MAX_BUSQUEDAS_POR_MINUTO seteada, el default es 30 (no un límite generoso como el de test) — el request 31 de la misma IP cae en 429 (server.ts:85)", async () => {
    const ip = "198.51.100.77";
    let ultimoStatus = 0;
    for (let i = 0; i < 31; i++) {
      const r = await request(app).get("/api/buscar/leyes?q=zzzcorsratedefault").set("CF-Connecting-IP", ip);
      ultimoStatus = r.status;
      if (ultimoStatus === 429) break;
    }
    expect(ultimoStatus).toBe(429);
  });
});
