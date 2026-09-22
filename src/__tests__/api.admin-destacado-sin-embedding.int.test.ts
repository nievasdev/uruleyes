/**
 * Test de INTEGRACIÓN del PUT /api/admin/destacados cuando la semántica está
 * "disponible" pero el embebido de la consulta falla (modelo caído). Archivo
 * APARTE de api.admin-bordes.int.test.ts porque necesita
 * `semanticaDisponible: async () => true` — mockear eso ahí adentro
 * degradaría las queries pgvector reales de las demás rutas de ese archivo.
 *
 * Cubre admin.ts ~900-901: el catch de embeberConsulta() avisa por
 * console.warn pero NO aborta el alta — el destacado se guarda igual, solo
 * que sin q_embedding (degradación, no error; ver el comentario de
 * traerDestacado en destacados-db.ts).
 */
import { describe, it, beforeAll, afterAll, expect, vi } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { pool } from "../comun/db";
import { ejecutarMigraciones } from "../comun/migrations";

const HAY_DB = !!process.env.TEST_DATABASE_URL;
const suite = HAY_DB ? describe : describe.skip;

vi.mock("../comun/embeddings/pool", () => ({
  semanticaDisponible: async () => true,
  embeberConsulta: vi.fn(),
  precalentarConsultas: vi.fn(async () => {}),
}));

const ADMIN_KEY = "clave-test-destacado-sin-embedding";
const FUENTE = "parlamento-ley-77900";

suite("PUT /api/admin/destacados con embeberConsulta rechazando (modelo caído)", () => {
  let app: Express;

  beforeAll(async () => {
    process.env.ADMIN_KEY = ADMIN_KEY;
    await ejecutarMigraciones();
    await pool.query(
      `INSERT INTO leyes (fuente_id, numero_ley, titulo, fecha_promulgacion, texto_completo, acceso)
       VALUES ($1, 77900, 'Ley de prueba destacado sin embedding', '2020-01-01', 'Texto de prueba.', 'completo')
       ON CONFLICT (fuente_id) DO NOTHING`,
      [FUENTE]
    );
    const { crearApp } = await import("../api/server.js");
    app = crearApp();
  });

  afterAll(async () => {
    await pool.query(`DELETE FROM destacados WHERE fuente_id = $1`, [FUENTE]);
    await pool.query(`DELETE FROM leyes WHERE fuente_id = $1`, [FUENTE]);
    delete process.env.ADMIN_KEY;
    await pool.end();
  });

  it("200 + warning 'No se pudo embeber la query del destacado', el destacado queda guardado sin q_embedding", async () => {
    const { embeberConsulta } = await import("../comun/embeddings/pool.js");
    vi.mocked(embeberConsulta).mockRejectedValueOnce(new Error("modelo caído"));
    const spyWarn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const r = await request(app)
      .put("/api/admin/destacados/" + encodeURIComponent("consulta sin embedding"))
      .set("X-Admin-Key", ADMIN_KEY)
      .send({ fuenteId: FUENTE });

    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
    expect(r.body.destacado.fuente_id).toBe(FUENTE);
    expect(spyWarn).toHaveBeenCalledWith(
      expect.stringContaining("No se pudo embeber la query del destacado")
    );

    const { rows } = await pool.query(`SELECT q_embedding FROM destacados WHERE fuente_id = $1`, [FUENTE]);
    expect(rows[0].q_embedding).toBeNull();

    spyWarn.mockRestore();
  });
});
