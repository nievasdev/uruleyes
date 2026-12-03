/**
 * Load shedding on the norm page (leyes.ts): past the in-flight cap set by MAX_INFLIGHT_LEY it
 * answers 503 (R-72; CA-123). A file of its own because the cap is read once, when the module is
 * evaluated: it is fixed with `vi.hoisted` before any import, so the server is imported only once.
 * Runs on its own database (int-database.setup.mts).
 */
import { describe, it, expect, beforeAll, vi } from "vitest";
import request from "supertest";
import { pool } from "../comun/db";
import { ejecutarMigraciones } from "../comun/migrations";
import { crearApp } from "../api/server";

vi.hoisted(() => {
  process.env.MAX_INFLIGHT_LEY = "0";
});

const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;

const HTTP_SERVICE_UNAVAILABLE = 503;
const LAW_SOURCE_ID = "parlamento-ley-100";
const LAW_NUMBER = 100;

suite("norm page load shedding", () => {
  beforeAll(async () => {
    await ejecutarMigraciones();
    await pool.query(
      `INSERT INTO leyes (fuente_id, numero_ley, titulo, texto_completo, acceso, tipo_norma)
       VALUES ($1, $2, 'Título', 'Artículo 1. Primero.', 'completo', 'ley')`,
      [LAW_SOURCE_ID, LAW_NUMBER],
    );
  });

  it("answers 503 for an existing norm when the in-flight cap is zero", async () => {
    const response = await request(crearApp()).get(`/api/leyes/${LAW_SOURCE_ID}`);

    expect(response.status).toBe(HTTP_SERVICE_UNAVAILABLE);
  });
});
