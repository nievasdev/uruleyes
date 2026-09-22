/**
 * Test de INTEGRACIÓN de POST /api/feedback con la semántica APAGADA
 * (`semanticaDisponible` mockeada a false): ejercita la rama de
 * feedback.ts que arma el INSERT/UPSERT de feedback_relevancia SIN
 * q_embedding (líneas 138 y 145 del handler) — la rama con embedding ya
 * la cubre api.int.test.ts (que corre contra un Postgres con pgvector
 * operativo, así que `semanticaDisponible()` da true ahí).
 *
 * Archivo APARTE porque el mock de "../comun/embeddings/pool" choca con
 * el resto de las filas de feedback en api.int.test.ts (que SÍ ejercitan
 * el camino con embedding real). Mismo patrón de mock que
 * api.alias-fragmento.int.test.ts.
 */
import { describe, it, beforeAll, afterAll, expect, vi } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { pool } from "../comun/db";
import { ejecutarMigraciones } from "../comun/migrations";

const HAY_DB = !!process.env.TEST_DATABASE_URL;
const suite = HAY_DB ? describe : describe.skip;

vi.mock("../comun/embeddings/pool", () => ({
  semanticaDisponible: vi.fn(async () => false),
  embeberConsulta: vi.fn(async () => {
    throw new Error("no debería llamarse con la semántica apagada");
  }),
  precalentarConsultas: vi.fn(async () => {}),
  vectorALiteral: vi.fn(() => "[]"),
}));

const FUENTE = "parlamento-ley-40010";
const TERMINO = "zzzfeedbacksinsemantica";

suite("POST /api/feedback con semántica apagada (sin q_embedding)", () => {
  let app: Express;

  beforeAll(async () => {
    await ejecutarMigraciones();
    await pool.query(`DELETE FROM feedback_relevancia WHERE fuente_id = $1`, [FUENTE]);
    await pool.query(`DELETE FROM feedback_votos WHERE fuente_id = $1`, [FUENTE]);
    await pool.query(`DELETE FROM leyes WHERE fuente_id = $1`, [FUENTE]);
    await pool.query(
      `INSERT INTO leyes (fuente_id, numero_ley, titulo, fecha_promulgacion, texto_completo, acceso)
       VALUES ($1, 40010, 'Ley de prueba sin semántica', '2020-01-01', $2, 'completo')`,
      [FUENTE, `${TERMINO} contenido de prueba.`],
    );
    const { crearApp } = await import("../api/server.js");
    app = crearApp();
  });

  afterAll(async () => {
    await pool.query(`DELETE FROM feedback_relevancia WHERE fuente_id = $1`, [FUENTE]);
    await pool.query(`DELETE FROM feedback_votos WHERE fuente_id = $1`, [FUENTE]);
    await pool.query(`DELETE FROM leyes WHERE fuente_id = $1`, [FUENTE]);
    await pool.end();
  });

  it("201 y la fila queda con q_embedding IS NULL", async () => {
    const r = await request(app)
      .post("/api/feedback")
      .set("CF-Connecting-IP", "10.9.9.1")
      .send({ q: TERMINO, fuenteId: FUENTE });
    expect(r.status).toBe(201);
    expect(r.body).toEqual({ ok: true, votos: 1 });

    const fila = await pool.query<{ q_embedding: unknown }>(
      `SELECT q_embedding FROM feedback_relevancia WHERE fuente_id = $1 AND q_normalizada = $2`,
      [FUENTE, TERMINO],
    );
    expect(fila.rows).toHaveLength(1);
    expect(fila.rows[0].q_embedding).toBeNull();
  });
});
