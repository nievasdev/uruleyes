/**
 * Test de INTEGRACIÓN de los huecos funcionales y bordes de `src/api/admin.ts`
 * que ningún otro archivo cubre todavía: CRUD de sinónimos, listado de
 * sugerencias y una tabla de validaciones sueltas (una aserción de status por
 * fila). Se auto-saltea sin TEST_DATABASE_URL; corre con vitest.int.config.ts.
 *
 * Mismo setup que el describe "admin: /api/admin/alias" de api.int.test.ts:
 * process.env.ADMIN_KEY + header X-Admin-Key.
 *
 * El caso de destacados con embeddings semánticos ("no se pudo embeber la
 * query") vive en un archivo aparte (api.admin-destacado-sin-embedding.int.test.ts)
 * porque necesita semanticaDisponible() => true, y mockear eso acá rompería
 * las demás rutas de este archivo (pgvector real).
 */
import { describe, it, beforeAll, afterAll, expect } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { pool } from "../comun/db";
import { ejecutarMigraciones } from "../comun/migrations";

const HAY_DB = !!process.env.TEST_DATABASE_URL;
const suite = HAY_DB ? describe : describe.skip;

const ADMIN_KEY = "clave-test-admin-bordes";

suite("admin: bordes de sinónimos, sugerencias y validaciones sueltas", () => {
  let app: Express;

  beforeAll(async () => {
    process.env.ADMIN_KEY = ADMIN_KEY;
    await ejecutarMigraciones();
    const { crearApp } = await import("../api/server.js");
    app = crearApp();
  });

  afterAll(async () => {
    await pool.query(`DELETE FROM sinonimos WHERE termino LIKE $1`, ["%bordestest%"]);
    await pool.query(`DELETE FROM sinonimos WHERE termino = 'despido'`);
    delete process.env.ADMIN_KEY;
    await pool.end();
  });

  describe("CRUD de sinónimos", () => {
    afterAll(async () => {
      await pool.query(`DELETE FROM sinonimos WHERE termino LIKE $1`, ["%bordestest%"]);
      await pool.query(`DELETE FROM sinonimos WHERE termino = 'despido'`);
    });

    it("GET /api/admin/sinonimos → 200, data ordenado por termino", async () => {
      await request(app)
        .put("/api/admin/sinonimos/zbordestest")
        .set("X-Admin-Key", ADMIN_KEY)
        .send({ sinonimos: ["algo"] });
      await request(app)
        .put("/api/admin/sinonimos/abordestest")
        .set("X-Admin-Key", ADMIN_KEY)
        .send({ sinonimos: ["algo"] });

      const r = await request(app).get("/api/admin/sinonimos").set("X-Admin-Key", ADMIN_KEY);
      expect(r.status).toBe(200);
      const terminos = (r.body.data as { termino: string }[]).map(f => f.termino);
      const ordenado = [...terminos].sort();
      expect(terminos).toEqual(ordenado);
      expect(terminos).toContain("abordestest");
      expect(terminos).toContain("zbordestest");
    });

    it("PUT /sinonimos/despido recarga el diccionario en memoria: la búsqueda muestra el sinónimo nuevo sin reiniciar", async () => {
      const put = await request(app)
        .put("/api/admin/sinonimos/despido")
        .set("X-Admin-Key", ADMIN_KEY)
        .send({ sinonimos: ["cese laboral"] });
      expect(put.status).toBe(200);
      expect(put.body).toEqual({ ok: true, termino: "despido", sinonimos: ["cese laboral"] });

      const busqueda = await request(app).get("/api/buscar/leyes?q=" + encodeURIComponent("despido test"));
      expect(busqueda.status).toBe(200);
      expect(busqueda.body.sinonimos.despido).toEqual(["cese laboral"]);
    });

    it("PUT con término de 1 char → 400", async () => {
      const r = await request(app)
        .put("/api/admin/sinonimos/a")
        .set("X-Admin-Key", ADMIN_KEY)
        .send({ sinonimos: ["algo"] });
      expect(r.status).toBe(400);
    });

    it("PUT sin array de sinónimos → 400", async () => {
      const r = await request(app)
        .put("/api/admin/sinonimos/zbordestest2")
        .set("X-Admin-Key", ADMIN_KEY)
        .send({});
      expect(r.status).toBe(400);
    });

    it("PUT con array de 11 sinónimos → 400", async () => {
      const r = await request(app)
        .put("/api/admin/sinonimos/zbordestest3")
        .set("X-Admin-Key", ADMIN_KEY)
        .send({ sinonimos: Array.from({ length: 11 }, (_, i) => `s${i}`) });
      expect(r.status).toBe(400);
    });

    it("PUT con todos los sinónimos iguales al término → 400 (ninguno válido)", async () => {
      const r = await request(app)
        .put("/api/admin/sinonimos/zbordestest4")
        .set("X-Admin-Key", ADMIN_KEY)
        .send({ sinonimos: ["zbordestest4", "ZBORDESTEST4"] });
      expect(r.status).toBe(400);
    });

    it("PUT con un elemento no-string en el array → se descarta (normalizarTermino) y el resto sigue → 200", async () => {
      const r = await request(app)
        .put("/api/admin/sinonimos/zbordestest6")
        .set("X-Admin-Key", ADMIN_KEY)
        .send({ sinonimos: [123, "algo valido"] });
      expect(r.status).toBe(200);
      expect(r.body.sinonimos).toEqual(["algo valido"]);
      await pool.query(`DELETE FROM sinonimos WHERE termino = 'zbordestest6'`);
    });

    it("DELETE de un término existente → 200; volver a borrarlo → 404", async () => {
      await request(app)
        .put("/api/admin/sinonimos/zbordestest5")
        .set("X-Admin-Key", ADMIN_KEY)
        .send({ sinonimos: ["algo"] });

      const del = await request(app).delete("/api/admin/sinonimos/zbordestest5").set("X-Admin-Key", ADMIN_KEY);
      expect(del.status).toBe(200);
      expect(del.body).toEqual({ ok: true, termino: "zbordestest5" });

      const del2 = await request(app).delete("/api/admin/sinonimos/zbordestest5").set("X-Admin-Key", ADMIN_KEY);
      expect(del2.status).toBe(404);
    });

    it("DELETE con término de 1 char → 400", async () => {
      const r = await request(app).delete("/api/admin/sinonimos/a").set("X-Admin-Key", ADMIN_KEY);
      expect(r.status).toBe(400);
    });
  });

  describe("GET /api/admin/sugerencias (listado paginado)", () => {
    const Q_BORDES = "zzzbordessugerencia";

    beforeAll(async () => {
      await pool.query(`DELETE FROM sugerencias_query WHERE q_normalizada = $1`, [Q_BORDES]);
      await pool.query(
        `INSERT INTO sugerencias_query (q_normalizada, q_ejemplo, sugerencia, origen, estado, personas)
         VALUES ($1, $1, 'una sugerencia', 'manual', 'pendiente', 1)`,
        [Q_BORDES]
      );
    });

    afterAll(async () => {
      await pool.query(`DELETE FROM sugerencias_query WHERE q_normalizada = $1`, [Q_BORDES]);
    });

    it("sin estado → 200 con total/totalPages", async () => {
      const r = await request(app).get("/api/admin/sugerencias").set("X-Admin-Key", ADMIN_KEY);
      expect(r.status).toBe(200);
      expect(typeof r.body.total).toBe("number");
      expect(typeof r.body.totalPages).toBe("number");
    });

    it("estado=pendiente → 200, filtrado", async () => {
      const r = await request(app).get("/api/admin/sugerencias?estado=pendiente").set("X-Admin-Key", ADMIN_KEY);
      expect(r.status).toBe(200);
      expect(
        (r.body.data as { estado: string }[]).every(f => f.estado === "pendiente")
      ).toBe(true);
      expect(r.body.data.some((f: { q_normalizada: string }) => f.q_normalizada === Q_BORDES)).toBe(true);
    });

    it("estado=xxx → 400", async () => {
      const r = await request(app).get("/api/admin/sugerencias?estado=xxx").set("X-Admin-Key", ADMIN_KEY);
      expect(r.status).toBe(400);
    });
  });

  describe("ramas de WHERE vacío (sin filtros) — fuera del alcance funcional de esta tarea, pero dentro de admin.ts", () => {
    // construirFiltros() arma whereSql condicionalmente (`where.length ? ... : ""`);
    // el resto de la suite solo llama a estos dos endpoints CON desde/hasta, así
    // que la rama "sin ningún filtro" (WHERE vacío) nunca se ejercía.
    it("GET /busquedas/agregados sin ningún filtro → 200 (rama WHERE vacío)", async () => {
      const r = await request(app).get("/api/admin/busquedas/agregados").set("X-Admin-Key", ADMIN_KEY);
      expect(r.status).toBe(200);
    });

    it("GET /eventos/agregados sin ningún filtro → 200 (rama WHERE vacío)", async () => {
      const r = await request(app).get("/api/admin/eventos/agregados").set("X-Admin-Key", ADMIN_KEY);
      expect(r.status).toBe(200);
    });

    it("GET /busquedas sin ningún filtro → 200 (rama WHERE vacío)", async () => {
      const r = await request(app).get("/api/admin/busquedas").set("X-Admin-Key", ADMIN_KEY);
      expect(r.status).toBe(200);
    });

    it("topNormas: fuente_id sin norma asociada (LEFT JOIN sin match) y solo clicks (sin dwell) → titulo/numeroLey/tipoNorma/dwellMedianaMs viajan null", async () => {
      const FUENTE_HUERFANA = "zzz-bordes-fuente-sin-norma";
      await pool.query(`DELETE FROM eventos_navegacion WHERE fuente_id = $1`, [FUENTE_HUERFANA]);
      await pool.query(
        `INSERT INTO eventos_navegacion (ip_hash, tipo, q, q_normalizada, endpoint, fuente_id, posicion)
         VALUES ('hash-bordes', 'click', 'q bordes', 'q bordes', 'leyes', $1, 1)`,
        [FUENTE_HUERFANA]
      );
      try {
        const r = await request(app).get("/api/admin/eventos/agregados").set("X-Admin-Key", ADMIN_KEY);
        expect(r.status).toBe(200);
        const fila = (r.body.topNormas as Array<{ fuenteId: string }>).find(
          f => f.fuenteId === FUENTE_HUERFANA
        );
        expect(fila).toEqual(
          expect.objectContaining({
            titulo: null,
            numeroLey: null,
            tipoNorma: null,
            dwellMedianaMs: null,
          })
        );
      } finally {
        await pool.query(`DELETE FROM eventos_navegacion WHERE fuente_id = $1`, [FUENTE_HUERFANA]);
      }
    });

    it("page/pageSize no numéricos → caen al default (Math.max/|| de parsePaginacionAdmin)", async () => {
      const r = await request(app)
        .get("/api/admin/sugerencias?page=0&pageSize=0")
        .set("X-Admin-Key", ADMIN_KEY);
      expect(r.status).toBe(200);
      expect(r.body.page).toBe(1);
    });
  });

  describe("validaciones sueltas (una aserción de status por fila)", () => {
    const casos: Array<[string, () => request.Test, number]> = [
      [
        "GET /busquedas?hasta=no-es-fecha → 400",
        () => request(app).get("/api/admin/busquedas?hasta=no-es-fecha").set("X-Admin-Key", ADMIN_KEY),
        400,
      ],
      [
        "GET /busquedas?endpoint=articulos → 200",
        () => request(app).get("/api/admin/busquedas?endpoint=articulos").set("X-Admin-Key", ADMIN_KEY),
        200,
      ],
      [
        "GET /busquedas?modo=and → 200",
        () => request(app).get("/api/admin/busquedas?modo=and").set("X-Admin-Key", ADMIN_KEY),
        200,
      ],
      [
        "POST /feedback/abc/aprobar → 400",
        () => request(app).post("/api/admin/feedback/abc/aprobar").set("X-Admin-Key", ADMIN_KEY),
        400,
      ],
      [
        "POST /sugerencias/0/aprobar → 400",
        () => request(app).post("/api/admin/sugerencias/0/aprobar").set("X-Admin-Key", ADMIN_KEY),
        400,
      ],
      [
        "PUT /alias/x (1 char) → 400",
        () => request(app).put("/api/admin/alias/x").set("X-Admin-Key", ADMIN_KEY).send({ numeroLey: 1 }),
        400,
      ],
      [
        "DELETE /alias/x (1 char) → 400",
        () => request(app).delete("/api/admin/alias/x").set("X-Admin-Key", ADMIN_KEY),
        400,
      ],
      [
        "PUT /alias/foo con { numeroLey, fuenteId } (los dos) → 400",
        () =>
          request(app)
            .put("/api/admin/alias/foo")
            .set("X-Admin-Key", ADMIN_KEY)
            .send({ numeroLey: 1, fuenteId: "x" }),
        400,
      ],
      [
        "PUT /alias/foo con {} (ninguno) → 400",
        () => request(app).put("/api/admin/alias/foo").set("X-Admin-Key", ADMIN_KEY).send({}),
        400,
      ],
      [
        "PUT /alias/foo con { fuenteId: '  ' } → 400",
        () =>
          request(app).put("/api/admin/alias/foo").set("X-Admin-Key", ADMIN_KEY).send({ fuenteId: "  " }),
        400,
      ],
      [
        "PUT /alias/foo con { fuenteId: 'no-existe' } → 404",
        () =>
          request(app)
            .put("/api/admin/alias/foo")
            .set("X-Admin-Key", ADMIN_KEY)
            .send({ fuenteId: "no-existe" }),
        404,
      ],
      [
        "POST /feedback/999999/aprobar → 404",
        () => request(app).post("/api/admin/feedback/999999/aprobar").set("X-Admin-Key", ADMIN_KEY),
        404,
      ],
      [
        "POST /feedback/abc/rechazar → 400",
        () => request(app).post("/api/admin/feedback/abc/rechazar").set("X-Admin-Key", ADMIN_KEY),
        400,
      ],
      [
        "POST /feedback/999999/rechazar → 404",
        () => request(app).post("/api/admin/feedback/999999/rechazar").set("X-Admin-Key", ADMIN_KEY),
        404,
      ],
      [
        "PUT /sugerencias/%20 → 400",
        () =>
          request(app)
            .put("/api/admin/sugerencias/%20")
            .set("X-Admin-Key", ADMIN_KEY)
            .send({ sugerencia: "x" }),
        400,
      ],
      [
        "PUT /destacados/%20 → 400",
        () =>
          request(app)
            .put("/api/admin/destacados/%20")
            .set("X-Admin-Key", ADMIN_KEY)
            .send({ fuenteId: "x" }),
        400,
      ],
      [
        "PUT /sugerencias/foo con { sugerencia: '' } → 400",
        () =>
          request(app)
            .put("/api/admin/sugerencias/foo")
            .set("X-Admin-Key", ADMIN_KEY)
            .send({ sugerencia: "" }),
        400,
      ],
      [
        "PUT /sugerencias/foo sin campo sugerencia (undefined, no string) → 400",
        () => request(app).put("/api/admin/sugerencias/foo").set("X-Admin-Key", ADMIN_KEY).send({}),
        400,
      ],
      [
        "POST /sugerencias/abc/rechazar → 400",
        () => request(app).post("/api/admin/sugerencias/abc/rechazar").set("X-Admin-Key", ADMIN_KEY),
        400,
      ],
      [
        "PUT /sugerencias/foo con { sugerencia: 'x', estado: 'zzz' } → 400",
        () =>
          request(app)
            .put("/api/admin/sugerencias/foo")
            .set("X-Admin-Key", ADMIN_KEY)
            .send({ sugerencia: "x", estado: "zzz" }),
        400,
      ],
      [
        "POST /sugerencias/999999/aprobar → 404",
        () => request(app).post("/api/admin/sugerencias/999999/aprobar").set("X-Admin-Key", ADMIN_KEY),
        404,
      ],
      [
        "POST /sugerencias/999999/rechazar → 404",
        () => request(app).post("/api/admin/sugerencias/999999/rechazar").set("X-Admin-Key", ADMIN_KEY),
        404,
      ],
      [
        "PUT /destacados/foo con { fuenteId: '' } → 400",
        () =>
          request(app).put("/api/admin/destacados/foo").set("X-Admin-Key", ADMIN_KEY).send({ fuenteId: "" }),
        400,
      ],
      [
        "PUT /destacados/foo sin campo fuenteId (undefined, no string) → 400",
        () => request(app).put("/api/admin/destacados/foo").set("X-Admin-Key", ADMIN_KEY).send({}),
        400,
      ],
      [
        "DELETE /destacados/ley%2019889 (normaliza a '') → 400",
        () => request(app).delete("/api/admin/destacados/ley%2019889").set("X-Admin-Key", ADMIN_KEY),
        400,
      ],
    ];

    it.each(casos)("%s", async (_desc, hacer, esperado) => {
      const r = await hacer();
      expect(r.status).toBe(esperado);
    });
  });
});
