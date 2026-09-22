/**
 * Tests de INTEGRACIÓN de las ramas de DEGRADACIÓN de la API: cada `catch`
 * que envuelve una query "extra" (destacado, boost de feedback, promoción
 * por alias, título de norma para el envelope) y hace `console.warn` en vez
 * de tumbar la búsqueda, más los `catch` que sí responden 500 (listado y
 * detalle de sentencias, jurisprudencia de una norma, búsqueda de
 * sentencias) y el error handler global de server.ts. Task 4 del plan de
 * cobertura de src/api/** (ver .superpowers/sdd/2026-09-21-cobertura-api-100/).
 *
 * Los dos catches que necesitan un módulo FRESCO (`haySemantica`, cacheado a
 * nivel de módulo) o un mock de `embeberConsulta` que chocaría con el resto
 * de las filas de acá viven en archivos aparte:
 * `api.degradacion-semantica.int.test.ts` y
 * `api.degradacion-feedback-embed.int.test.ts`.
 *
 * Patrón `fallarQuery` (inyección de falla en UNA query puntual, por
 * fragmento de SQL) y el espía de `console.warn`: ver "Patrones
 * compartidos" en docs/superpowers/plans/2026-09-21-cobertura-api-100.md.
 * numero_ley en el rango 77920-77930 (convención de contexto-comun.md).
 */
import { describe, it, beforeAll, afterAll, expect, vi } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { pool } from "../comun/db";
import { ejecutarMigraciones } from "../comun/migrations";
import { crearApp } from "../api/server";
import { limpiarCacheBusqueda } from "../api/middleware";

const HAY_DB = !!process.env.TEST_DATABASE_URL;
const suite = HAY_DB ? describe : describe.skip;

/** Mismo patrón que "Patrones compartidos" del plan. */
function fallarQuery(fragmentoSql: string) {
  const original = pool.query.bind(pool);
  return vi.spyOn(pool, "query").mockImplementation(((sql: unknown, ...resto: unknown[]) => {
    const texto = typeof sql === "string" ? sql : (sql as { text?: string })?.text ?? "";
    if (texto.includes(fragmentoSql)) return Promise.reject(new Error("falla simulada"));
    return (original as (...a: unknown[]) => unknown)(sql, ...resto);
  }) as typeof pool.query);
}

const ADMIN_KEY = "clave-test-degradacion";

suite("API de integración — ramas de degradación (catch → warn/500)", () => {
  let app: Express;

  beforeAll(async () => {
    process.env.ADMIN_KEY = ADMIN_KEY;
    await ejecutarMigraciones();
    app = crearApp();

    // ── Ley para el destacado (77920) ──
    await pool.query(
      `INSERT INTO leyes (fuente_id, numero_ley, titulo, fecha_promulgacion, texto_completo, acceso, vigencia)
       VALUES ('parlamento-ley-77920', 77920, 'Ley de prueba destacado 77920', '2020-01-01', 'texto sin relación.', 'completo', 'vigente')`
    );

    // ── Ley + feedback aprobado para "mapeo a leyes" (77921) ──
    await pool.query(
      `INSERT INTO leyes (fuente_id, numero_ley, titulo, fecha_promulgacion, texto_completo, acceso, vigencia)
       VALUES ('parlamento-ley-77921', 77921, 'Ley de prueba mapeo leyes', '2020-01-01', 'zzzmapeoleyes77921 contenido de prueba.', 'completo', 'vigente')`
    );
    await pool.query(
      `INSERT INTO feedback_relevancia (fuente_id, q, q_normalizada, votos, estado)
       VALUES ('parlamento-ley-77921', 'zzzmapeoleyes77921', 'zzzmapeoleyes77921', 3, 'aprobada')`
    );

    // ── Ley para la promoción por alias (77922): SIN el término en su
    // texto/título, para que sin promoción no aparezca por FTS ──
    await pool.query(
      `INSERT INTO leyes (fuente_id, numero_ley, titulo, fecha_promulgacion, texto_completo, acceso, vigencia)
       VALUES ('parlamento-ley-77922', 77922, 'Norma sin relación 77922', '2020-01-01', 'contenido sin relación alguna.', 'completo', 'vigente')`
    );
    const putAlias = await request(app)
      .put("/api/admin/alias/zzzaliaspromo77922")
      .set("X-Admin-Key", ADMIN_KEY)
      .send({ fuenteId: "parlamento-ley-77922" });
    expect(putAlias.status).toBe(200);

    // ── Ley + artículo + feedback aprobado para "mapeo a artículos" (77923) ──
    await pool.query(
      `INSERT INTO leyes (fuente_id, numero_ley, titulo, fecha_promulgacion, texto_completo, acceso, vigencia)
       VALUES ('parlamento-ley-77923', 77923, 'Ley de prueba mapeo artículos', '2020-01-01', 'contenido de prueba.', 'completo', 'vigente')`
    );
    await pool.query(
      `INSERT INTO leyes_articulos (fuente_id, ordinal, numero, texto)
       VALUES ('parlamento-ley-77923', 1, '1', 'zzzmapeoart77923 texto del artículo de prueba.')`
    );
    await pool.query(
      `INSERT INTO feedback_relevancia (fuente_id, q, q_normalizada, votos, estado)
       VALUES ('parlamento-ley-77923', 'zzzmapeoart77923', 'zzzmapeoart77923', 2, 'aprobada')`
    );

    // ── Ley para el boost de feedback genérico (77924) ──
    await pool.query(
      `INSERT INTO leyes (fuente_id, numero_ley, titulo, fecha_promulgacion, texto_completo, acceso, vigencia)
       VALUES ('parlamento-ley-77924', 77924, 'Ley de prueba boost genérico', '2020-01-01', 'zzzboostgen77924 contenido de prueba.', 'completo', 'vigente')`
    );

    // ── Código + alias para el título del envelope (77925) ──
    await pool.query(
      `INSERT INTO leyes (fuente_id, numero_ley, tipo_norma, titulo, fecha_promulgacion, texto_completo, acceso, vigencia)
       VALUES ('parlamento-ley-77925', NULL, 'codigo', 'Zzz Titulo Envelope 77925', '2020-01-01', 'contenido del código de prueba.', 'completo', 'vigente')`
    );
    await pool.query(
      `INSERT INTO leyes_articulos (fuente_id, ordinal, numero, texto)
       VALUES ('parlamento-ley-77925', 1, '1', 'Artículo de prueba del código 77925.')`
    );
    const putAliasTitulo = await request(app)
      .put("/api/admin/alias/zzztitulo77925")
      .set("X-Admin-Key", ADMIN_KEY)
      .send({ fuenteId: "parlamento-ley-77925" });
    expect(putAliasTitulo.status).toBe(200);

    // ── Ley para /api/leyes/:fuenteId/sentencias (77926) ──
    await pool.query(
      `INSERT INTO leyes (fuente_id, numero_ley, tipo_norma, titulo, fecha_promulgacion, texto_completo, acceso, vigencia)
       VALUES ('parlamento-ley-77926', 77926, 'ley', 'Ley de prueba jurisprudencia 77926', '2020-01-01', 'contenido de prueba.', 'completo', 'vigente')`
    );

    // ── Destacado (después de que exista la ley 77920) ──
    const putDest = await request(app)
      .put("/api/admin/destacados/zzzdestacado77920")
      .set("X-Admin-Key", ADMIN_KEY)
      .send({ fuenteId: "parlamento-ley-77920" });
    expect(putDest.status).toBe(200);
  });

  afterAll(async () => {
    await pool.query(`DELETE FROM alias_leyes WHERE termino IN ('zzzaliaspromo77922', 'zzztitulo77925')`);
    await pool.query(`DELETE FROM destacados WHERE q_normalizada = 'zzzdestacado77920'`);
    await pool.query(
      `DELETE FROM leyes WHERE numero_ley IN (77920, 77921, 77922, 77923, 77924, 77926) OR fuente_id = 'parlamento-ley-77925'`
    );
    delete process.env.ADMIN_KEY;
    await pool.end();
  });

  it("buscar/leyes.ts: destacado omitido si la query de traerDestacado falla → 200, destacado: null", async () => {
    limpiarCacheBusqueda();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const espia = fallarQuery("WHERE l.fuente_id = $1");
    try {
      const r = await request(app).get("/api/buscar/leyes?q=zzzdestacado77920");
      expect(r.status).toBe(200);
      expect(r.body.destacado).toBeNull();
      expect(warn.mock.calls.some(([m]) => String(m).includes("Destacado omitido"))).toBe(true);
    } finally {
      espia.mockRestore();
      warn.mockRestore();
    }
  });

  it("buscar/leyes.ts: boost de feedback degrada si falla el mapeo id→fuente_id de leyes", async () => {
    limpiarCacheBusqueda();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const espia = fallarQuery("SELECT id, fuente_id FROM leyes WHERE id = ANY($1::int[])");
    try {
      const r = await request(app).get("/api/buscar/leyes?q=zzzmapeoleyes77921");
      expect(r.status).toBe(200);
      const fuentes = r.body.data.map((f: { fuente_id: string }) => f.fuente_id);
      expect(fuentes).toContain("parlamento-ley-77921");
      expect(
        warn.mock.calls.some(([m]) => String(m).includes("Boost de feedback omitido (mapeo a leyes)"))
      ).toBe(true);
    } finally {
      espia.mockRestore();
      warn.mockRestore();
    }
  });

  it("buscar/leyes.ts: promoción por alias omitida si su query falla → la norma NO entra sin promoción", async () => {
    limpiarCacheBusqueda();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const espia = fallarQuery("SELECT id FROM leyes WHERE fuente_id = $1");
    try {
      const r = await request(app).get("/api/buscar/leyes?q=" + encodeURIComponent("zzzaliaspromo77922"));
      expect(r.status).toBe(200);
      const fuentes = r.body.data.map((f: { fuente_id: string }) => f.fuente_id);
      expect(fuentes).not.toContain("parlamento-ley-77922");
      expect(warn.mock.calls.some(([m]) => String(m).includes("Promoción por alias omitida"))).toBe(true);
    } finally {
      espia.mockRestore();
      warn.mockRestore();
    }
  });

  it("buscar/articulos.ts: boost de feedback degrada si falla el mapeo id→fuente_id de artículos", async () => {
    limpiarCacheBusqueda();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const espia = fallarQuery("SELECT id, fuente_id FROM leyes_articulos WHERE id = ANY($1)");
    try {
      const r = await request(app).get("/api/buscar/articulos?q=zzzmapeoart77923");
      expect(r.status).toBe(200);
      const fuentes = r.body.data.map((f: { fuente_id: string }) => f.fuente_id);
      expect(fuentes).toContain("parlamento-ley-77923");
      expect(
        warn.mock.calls.some(([m]) => String(m).includes("Boost de feedback/alias omitido (mapeo a artículos)"))
      ).toBe(true);
    } finally {
      espia.mockRestore();
      warn.mockRestore();
    }
  });

  it("server-comun.ts: buscarFactoresAprobados degrada a 'sin boost' si su propia query falla", async () => {
    limpiarCacheBusqueda();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const espia = fallarQuery("FROM feedback_relevancia WHERE q_normalizada = $1 AND estado = 'aprobada'");
    try {
      const r = await request(app).get("/api/buscar/leyes?q=zzzboostgen77924");
      expect(r.status).toBe(200);
      const fuentes = r.body.data.map((f: { fuente_id: string }) => f.fuente_id);
      expect(fuentes).toContain("parlamento-ley-77924");
      // "omitido: " (dos puntos+espacio pegado) para no matchear la variante
      // "omitido (mapeo a leyes): " de buscar/leyes.ts.
      expect(warn.mock.calls.some(([m]) => String(m).includes("Boost de feedback omitido: "))).toBe(true);
    } finally {
      espia.mockRestore();
      warn.mockRestore();
    }
  });

  it("server-comun.ts: filtros.titulo_norma degrada a null si tituloDeNorma falla", async () => {
    limpiarCacheBusqueda();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const espia = fallarQuery("SELECT titulo FROM leyes WHERE fuente_id = $1");
    try {
      const r = await request(app).get("/api/buscar/articulos?q=zzztitulo77925");
      expect(r.status).toBe(200);
      expect(r.body.filtros.fuente_id).toBe("parlamento-ley-77925");
      expect(r.body.filtros.titulo_norma).toBeNull();
      expect(
        warn.mock.calls.some(([m]) => String(m).includes("No se pudo resolver el título de"))
      ).toBe(true);
    } finally {
      espia.mockRestore();
      warn.mockRestore();
    }
  });

  it("sentencias.ts: GET /api/sentencias → 500 si la query de listado falla", async () => {
    const espia = fallarQuery("FROM sentencias");
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const r = await request(app).get("/api/sentencias");
      expect(r.status).toBe(500);
      expect(r.body).toEqual({ error: "Error consultando sentencias" });
    } finally {
      espia.mockRestore();
      errSpy.mockRestore();
    }
  });

  it("sentencias.ts: GET /api/sentencias/:fuenteId → 500 si la query de detalle falla", async () => {
    const espia = fallarQuery("FROM sentencias");
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const r = await request(app).get("/api/sentencias/no-importa-77926");
      expect(r.status).toBe(500);
      expect(r.body).toEqual({ error: "Error consultando la sentencia" });
    } finally {
      espia.mockRestore();
      errSpy.mockRestore();
    }
  });

  it("leyes.ts: GET /api/leyes/:fuenteId/sentencias → 500 si la query de citas falla", async () => {
    const espia = fallarQuery("JOIN sentencias_citas");
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const r = await request(app).get("/api/leyes/parlamento-ley-77926/sentencias");
      expect(r.status).toBe(500);
      expect(r.body).toEqual({ error: "Error consultando jurisprudencia de la norma" });
    } finally {
      espia.mockRestore();
      errSpy.mockRestore();
    }
  });

  it("buscar/sentencias.ts: GET /api/buscar/sentencias → 500 si la query FTS falla", async () => {
    const espia = fallarQuery("FROM sentencias");
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const r = await request(app).get("/api/buscar/sentencias?q=zzzsentbuscar77927");
      expect(r.status).toBe(500);
      expect(r.body).toEqual({ error: "Error buscando sentencias" });
    } finally {
      espia.mockRestore();
      errSpy.mockRestore();
    }
  });

  it("server.ts: body JSON malformado en POST /api/feedback cae en el error handler global", async () => {
    // Verificado empíricamente: express.json() rechaza el JSON malformado con
    // un next(err) que Express 5 reenvía al error handler de 4 argumentos de
    // server.ts (no hay ningún handler de errores intermedio para body-parser
    // acá) — cae en el 500 genérico, no en un 400 propio.
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const r = await request(app)
        .post("/api/feedback")
        .set("Content-Type", "application/json")
        .send('{"q":');
      expect(r.status).toBe(500);
      expect(r.body).toEqual({ error: "Error interno" });
      expect(errSpy.mock.calls.some(([m]) => String(m).includes("Error no manejado"))).toBe(true);
    } finally {
      errSpy.mockRestore();
    }
  });
});
