/**
 * Test de INTEGRACIÓN de POST /api/feedback cuando la semántica está
 * OPERATIVA pero `embeberConsulta` falla (feedback.ts:123-124): el voto
 * igual se registra SIN q_embedding, con un warning. Task 4 del plan de
 * cobertura de src/api/** (ver .superpowers/sdd/2026-09-21-cobertura-api-100/).
 *
 * Archivo APARTE, mismo motivo que api.feedback-sin-semantica.int.test.ts: el
 * mock de "../comun/embeddings/pool" chocaría con el resto de las filas de
 * feedback de api.int.test.ts/api.degradacion.int.test.ts. numero_ley 77928
 * (rango 77xxx de contexto-comun.md).
 */
import { describe, it, beforeAll, afterAll, expect, vi } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { pool } from "../comun/db";
import { ejecutarMigraciones } from "../comun/migrations";

const HAY_DB = !!process.env.TEST_DATABASE_URL;
const suite = HAY_DB ? describe : describe.skip;

const embeberConsultaMock = vi.fn(async () => [0.1]);

vi.mock("../comun/embeddings/pool", () => ({
  semanticaDisponible: vi.fn(async () => true),
  embeberConsulta: embeberConsultaMock,
  precalentarConsultas: vi.fn(async () => {}),
  vectorALiteral: vi.fn(() => "[0.1]"),
}));

const FUENTE = "parlamento-ley-77928";
const TERMINO = "zzzfeedbackembedfalla77928";

suite("POST /api/feedback: embeberConsulta falla con la semántica prendida", () => {
  let app: Express;

  beforeAll(async () => {
    await ejecutarMigraciones();
    await pool.query(`DELETE FROM feedback_relevancia WHERE fuente_id = $1`, [FUENTE]);
    await pool.query(`DELETE FROM feedback_votos WHERE fuente_id = $1`, [FUENTE]);
    await pool.query(`DELETE FROM leyes WHERE fuente_id = $1`, [FUENTE]);
    await pool.query(
      `INSERT INTO leyes (fuente_id, numero_ley, titulo, fecha_promulgacion, texto_completo, acceso)
       VALUES ($1, 77928, 'Ley de prueba embed de feedback falla', '2020-01-01', $2, 'completo')`,
      [FUENTE, `${TERMINO} contenido de prueba.`]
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

  it("201 igual (sin q_embedding) + warning 'No se pudo embeber la query de feedback'", async () => {
    embeberConsultaMock.mockRejectedValueOnce(new Error("modelo caído"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const r = await request(app)
        .post("/api/feedback")
        .set("CF-Connecting-IP", "10.9.9.28")
        .send({ q: TERMINO, fuenteId: FUENTE });
      expect(r.status).toBe(201);
      expect(r.body).toEqual({ ok: true, votos: 1 });

      const fila = await pool.query<{ q_embedding: unknown }>(
        `SELECT q_embedding FROM feedback_relevancia WHERE fuente_id = $1 AND q_normalizada = $2`,
        [FUENTE, TERMINO]
      );
      expect(fila.rows).toHaveLength(1);
      expect(fila.rows[0].q_embedding).toBeNull();
      expect(
        warn.mock.calls.some(([m]) => String(m).includes("No se pudo embeber la query de feedback"))
      ).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });
});
