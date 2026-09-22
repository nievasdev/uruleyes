/**
 * Test de INTEGRACIÓN del camino de ERROR de `arrancar()` (server.ts):
 * si `ejecutarMigraciones()` rechaza, el catch loguea y hace
 * `process.exit(1)` — el proceso real del API termina ahí. Archivo APARTE
 * porque mockea `../comun/migrations` a nivel de módulo (todo el archivo
 * ve la versión rota), lo que rompería el camino feliz de
 * api.arranque.int.test.ts si compartieran módulo.
 *
 * `process.exit` se espía con `mockImplementation` para que el test runner
 * no muera de verdad.
 */
import { describe, it, beforeAll, afterAll, expect, vi } from "vitest";
import { pool } from "../comun/db";

const HAY_DB = !!process.env.TEST_DATABASE_URL;
const suite = HAY_DB ? describe : describe.skip;

vi.mock("../comun/migrations", () => ({
  ejecutarMigraciones: vi.fn(async () => {
    throw new Error("migración rota (mock)");
  }),
}));

vi.mock("../comun/embeddings/pool", () => ({
  semanticaDisponible: vi.fn(async () => false),
  precalentarConsultas: vi.fn(async () => {}),
  estadoPool: vi.fn(() => "activo" as const),
  embeberConsulta: vi.fn(async () => []),
  vectorALiteral: vi.fn(() => "[]"),
}));

suite("arrancar(): camino de error (ejecutarMigraciones rechaza)", () => {
  let arrancar: typeof import("../api/server").arrancar;

  beforeAll(async () => {
    ({ arrancar } = await import("../api/server.js"));
  });

  afterAll(async () => {
    await pool.end();
  });

  it("loguea el error y hace process.exit(1) sin tirar", async () => {
    const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const resultado = await arrancar();
      expect(resultado).toBeUndefined();
      expect(exit).toHaveBeenCalledWith(1);
      expect(error).toHaveBeenCalledWith("Error fatal corriendo migraciones:", expect.any(Error));
    } finally {
      exit.mockRestore();
      error.mockRestore();
    }
  });
});
