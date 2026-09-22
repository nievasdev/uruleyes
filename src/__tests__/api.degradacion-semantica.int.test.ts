/**
 * Test de INTEGRACIÓN del catch de `haySemantica()` (server-comun.ts,
 * ~líneas 417-430): esa función cachea su resultado 60s A NIVEL DE MÓDULO,
 * así que la única forma de ejercitar el catch de forma determinística es
 * romper la query `embedding IS NOT NULL LIMIT 1` en la PRIMERA llamada de
 * un módulo recién importado — antes de que cualquier otro test caliente
 * el cache. Task 4 del plan de cobertura de src/api/**
 * (ver .superpowers/sdd/2026-09-21-cobertura-api-100/).
 *
 * Archivo APARTE (módulo fresco): mockea `semanticaDisponible` a `true`
 * (para que `haySemantica()` llegue a hacer la query de Postgres en vez de
 * cortocircuitar antes) y usa `fallarQuery` sobre esa query puntual, ANTES
 * de la primera búsqueda. server.ts se importa dinámicamente en beforeAll,
 * después de instalar el espía, para no correr el riesgo de que algún otro
 * import estático dispare `haySemantica()` primero.
 */
import { describe, it, beforeAll, afterAll, expect, vi } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { pool } from "../comun/db";
import { ejecutarMigraciones } from "../comun/migrations";

const HAY_DB = !!process.env.TEST_DATABASE_URL;
const suite = HAY_DB ? describe : describe.skip;

vi.mock("../comun/embeddings/pool", () => ({
  semanticaDisponible: vi.fn(async () => true),
  embeberConsulta: vi.fn(async () => []),
  precalentarConsultas: vi.fn(async () => {}),
  vectorALiteral: vi.fn(() => "[]"),
}));

const FUENTE = "parlamento-ley-77929";
const TERMINO = "zzzsemanticafalla77929";

suite("haySemantica(): catch en la PRIMERA llamada de un módulo fresco", () => {
  let app: Express;
  let espia: ReturnType<typeof vi.spyOn>;

  beforeAll(async () => {
    await ejecutarMigraciones();
    await pool.query(`DELETE FROM leyes WHERE fuente_id = $1`, [FUENTE]);
    await pool.query(
      `INSERT INTO leyes (fuente_id, numero_ley, titulo, fecha_promulgacion, texto_completo, acceso, vigencia)
       VALUES ($1, 77929, 'Ley de prueba semántica falla', '2020-01-01', $2, 'completo', 'vigente')`,
      [FUENTE, `${TERMINO} contenido de prueba.`]
    );

    // Instalado ANTES de importar server.ts: haySemantica() todavía no
    // corrió ninguna vez en este módulo (semanticaCache arranca en
    // { valor: false, hasta: 0 }), así que la primera búsqueda de acá abajo
    // es su primera invocación real.
    const original = pool.query.bind(pool);
    espia = vi.spyOn(pool, "query").mockImplementation(((sql: unknown, ...resto: unknown[]) => {
      const texto = typeof sql === "string" ? sql : (sql as { text?: string })?.text ?? "";
      if (texto.includes("embedding IS NOT NULL LIMIT 1")) return Promise.reject(new Error("falla simulada"));
      return (original as (...a: unknown[]) => unknown)(sql, ...resto);
    }) as typeof pool.query);

    const { crearApp } = await import("../api/server.js");
    app = crearApp();
  });

  afterAll(async () => {
    espia.mockRestore();
    await pool.query(`DELETE FROM leyes WHERE fuente_id = $1`, [FUENTE]);
    await pool.end();
  });

  it("200, semantica: false, y la búsqueda igual responde por FTS", async () => {
    const r = await request(app).get(`/api/buscar/leyes?q=${encodeURIComponent(TERMINO)}`);
    expect(r.status).toBe(200);
    expect(r.body.semantica).toBe(false);
    const fuentes = r.body.data.map((f: { fuente_id: string }) => f.fuente_id);
    expect(fuentes).toContain(FUENTE);
  });
});
