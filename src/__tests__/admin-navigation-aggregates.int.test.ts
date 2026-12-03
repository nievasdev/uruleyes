/**
 * Navigation aggregates (admin.ts, GET /api/admin/eventos/agregados): a query → norm pair that
 * only has dwell events (R-78; CA-146). Runs on its own database (int-database.setup.mts).
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { pool } from "../comun/db";
import { ejecutarMigraciones } from "../comun/migrations";
import { crearApp } from "../api/server";

const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;

const ADMIN_KEY = "admin-key-navigation-aggregates";
const HTTP_OK = 200;
const SOURCE_ID = "parlamento-ley-31000";
const NORMALIZED_QUERY = "dwell-only";
const DWELL_MS = 30_000;

async function seedDwellOnlyEvent(): Promise<void> {
  await pool.query(
    `INSERT INTO eventos_navegacion (ts, tipo, q, q_normalizada, endpoint, ip_hash, fuente_id, posicion, dwell_ms)
     VALUES ('2024-03-01T10:00:00Z', 'dwell', 'dwell only', $1, 'leyes', 'hash-dwell', $2, NULL, $3)`,
    [NORMALIZED_QUERY, SOURCE_ID, DWELL_MS],
  );
}

suite("admin navigation aggregates", () => {
  let app: Express;

  beforeAll(async () => {
    process.env.ADMIN_KEY = ADMIN_KEY;
    await ejecutarMigraciones();
    await seedDwellOnlyEvent();
    app = crearApp();
  });

  afterAll(() => {
    delete process.env.ADMIN_KEY;
  });

  describe("a query → norm pair that was read but never clicked", () => {
    it("has no average click position, and still reports its dwell", async () => {
      const response = await request(app)
        .get("/api/admin/eventos/agregados?desde=2024-03-01&hasta=2024-03-02")
        .set("X-Admin-Key", ADMIN_KEY);

      expect(response.status).toBe(HTTP_OK);
      expect(response.body.topQueryNorma).toEqual([
        {
          qNormalizada: NORMALIZED_QUERY,
          fuenteId: SOURCE_ID,
          titulo: null,
          clicks: 0,
          posicionPromedio: null,
          dwellMedianaMs: DWELL_MS,
          dwellMuestras: 1,
        },
      ]);
    });
  });
});
