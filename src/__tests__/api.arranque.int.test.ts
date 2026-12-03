/**
 * Tests de INTEGRACIÓN del arranque real del API (Task 5 del plan de
 * cobertura): `precalentar()`, `iniciarServidor()` y `arrancar()` — el
 * camino que antes vivía suelto en el bloque `if (require.main === module)`
 * de server.ts y por eso era invisible a los tests (nadie ejecuta ese
 * módulo como entry point durante la suite). Ahora `arrancar()` está
 * exportada y se puede invocar en proceso.
 *
 * `semanticaDisponible`/`precalentarConsultas`/`estadoPool` se mockean acá
 * (mismo patrón que el resto de los tests de integración del API) para
 * controlar las tres ramas de `precalentar()` sin depender del modelo ONNX
 * real ni de pgvector.
 */
import { describe, it, beforeAll, afterAll, afterEach, expect, vi } from "vitest";
import request from "supertest";
import { pool } from "../comun/db";
import { ejecutarMigraciones } from "../comun/migrations";

const HAY_DB = !!process.env.TEST_DATABASE_URL;
const suite = HAY_DB ? describe : describe.skip;

// PORT es una constante de módulo (`const PORT = intEnv("PORT", 4000)`,
// leída una sola vez al importar server.ts) — hay que fijarla ANTES de que
// se evalúe cualquier import, así arrancar() (que llama a iniciarServidor()
// sin argumento) escucha en un puerto efímero (0) en vez del 4000 real.
vi.hoisted(() => {
  process.env.PORT = "0";
});

const semanticaDisponible = vi.fn(async () => false);
const precalentarConsultas = vi.fn(async (_textos: string[]) => {});
const estadoPool = vi.fn((): "activo" | "degradado" | "sin-inicializar" => "activo");

vi.mock("../comun/embeddings/pool", () => ({
  semanticaDisponible: () => semanticaDisponible(),
  precalentarConsultas: (textos: string[]) => precalentarConsultas(textos),
  estadoPool: () => estadoPool(),
  embeberConsulta: vi.fn(async () => []),
  vectorALiteral: vi.fn(() => "[]"),
}));

suite("arranque del API: precalentar / iniciarServidor / arrancar", () => {
  let server: Pick<typeof import("../api/server"), "precalentar" | "iniciarServidor" | "arrancar">;

  beforeAll(async () => {
    await ejecutarMigraciones();
    // A `const` destructuring, not an assignment to outer `let`s: knip only sees the former.
    const { precalentar, iniciarServidor, arrancar } = await import("../api/server.js");
    server = { precalentar, iniciarServidor, arrancar };
  });

  afterEach(() => {
    semanticaDisponible.mockReset().mockResolvedValue(false);
    precalentarConsultas.mockReset().mockResolvedValue(undefined);
    estadoPool.mockReset().mockReturnValue("activo");
  });

  afterAll(async () => {
    await pool.end();
  });

  it("precalentar(): sin semántica disponible, no llama a precalentarConsultas (server.ts:197-221)", async () => {
    semanticaDisponible.mockResolvedValue(false);
    await server.precalentar();
    expect(precalentarConsultas).not.toHaveBeenCalled();
  });

  it("precalentar(): con semántica ok y pool degradado, llama a precalentarConsultas y avisa por consola", async () => {
    semanticaDisponible.mockResolvedValue(true);
    estadoPool.mockReturnValue("degradado");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await server.precalentar();
      expect(precalentarConsultas).toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("Pool de embeddings NO ACTIVO"));
    } finally {
      warn.mockRestore();
    }
  });

  it("precalentar(): si precalentarConsultas rechaza, avisa 'Pre-calentamiento omitido' y no tira", async () => {
    semanticaDisponible.mockResolvedValue(true);
    precalentarConsultas.mockRejectedValue(new Error("modelo no cargó"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await expect(server.precalentar()).resolves.toBeUndefined();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("Pre-calentamiento omitido"));
    } finally {
      warn.mockRestore();
    }
  });

  it("iniciarServidor(0): escucha y loguea 'API escuchando' por consola", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const srv = server.iniciarServidor(0);
    try {
      await new Promise<void>(resolve => srv.once("listening", resolve));
      expect(log).toHaveBeenCalledWith(expect.stringContaining("API escuchando"));
    } finally {
      log.mockRestore();
      await new Promise<void>(resolve => srv.close(() => resolve()));
    }
  });

  it("arrancar() (camino feliz): corre migraciones + recargas y devuelve el server escuchando", async () => {
    const srv = await server.arrancar();
    expect(srv).toBeDefined();
    try {
      const puerto = (srv!.address() as { port: number }).port;
      const r = await request(`http://127.0.0.1:${puerto}`).get("/health");
      expect(r.status).toBe(200);
      expect(r.body).toEqual({ ok: true });
    } finally {
      await new Promise<void>(resolve => srv!.close(() => resolve()));
    }
  });
});
