/**
 * The norm-reading endpoints (leyes.ts): the norm list, a norm's page with its articles and cache,
 * and the rulings that cite a norm (R-64, R-65, R-66, R-67; CA-122, CA-123, CA-129, CA-130). Runs
 * on its own database (int-database.setup.mts).
 */
import { describe, it, expect, beforeAll, afterEach, vi } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { pool } from "../comun/db";
import { ejecutarMigraciones } from "../comun/migrations";
import { crearApp } from "../api/server";

const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;

const HTTP_OK = 200;
const HTTP_NOT_FOUND = 404;
const HTTP_SERVER_ERROR = 500;
const HTTP_SERVICE_UNAVAILABLE = 503;
const PAGE_SIZE_TWO = 2;
const SECOND_PAGE = 2;
const NORMS = 4;
const CACHE_SECONDS = 300;
const LAW = { sourceId: "parlamento-ley-300", number: 300 };
const DECREE = { sourceId: "impo-decreto-200-2019", number: 200, year: 2019 };
/** A law that has a year: it is still matched as a law, never as a decree. */
const LAW_WITH_YEAR = { sourceId: "parlamento-ley-400", number: 400, year: 2020 };
/** A decree without a year: today it is matched as a law by its number (see the requirements). */
const UNDATED_DECREE = { sourceId: "impo-decreto-500", number: 500 };
const FULL_TEXT = "Artículo 1. Primero.\nArtículo 2. Segundo.";

interface NormSeed {
  sourceId: string;
  number: number | null;
  type: string;
  year?: number;
}

async function seedNorm({ sourceId, number, type, year }: NormSeed): Promise<void> {
  await pool.query(
    `INSERT INTO leyes (fuente_id, numero_ley, titulo, texto_completo, acceso, tipo_norma, anio_norma)
     VALUES ($1, $2, $3, $4, 'completo', $5, $6)`,
    [sourceId, number, `Título de ${sourceId}`, FULL_TEXT, type, year ?? null],
  );
}

async function seedArticle(sourceId: string, article: { ordinal: number; number: string }): Promise<void> {
  await pool.query(
    `INSERT INTO leyes_articulos (fuente_id, ordinal, numero, texto, notas) VALUES ($1, $2, $3, $4, NULL)`,
    [sourceId, article.ordinal, article.number, `Texto del artículo ${article.number}`],
  );
}

interface RulingSeed {
  sourceId: string;
  importance: string;
  date: string;
}

async function seedRuling({ sourceId, importance, date }: RulingSeed): Promise<number> {
  const result = await pool.query<{ id: number }>(
    `INSERT INTO sentencias (fuente_id, numero, anio, sede, importancia, fecha_sentencia, texto)
     VALUES ($1, '1/2020', 2020, 'Suprema Corte de Justicia', $2, $3, 'texto') RETURNING id`,
    [sourceId, importance, date],
  );
  return result.rows[0].id;
}

interface CitationSeed {
  rulingId: number;
  type: string;
  number: number;
  year?: number;
  article?: string;
}

async function seedCitation({ rulingId, type, number, year, article }: CitationSeed): Promise<void> {
  await pool.query(
    `INSERT INTO sentencias_citas (sentencia_id, tipo_norma, numero_norma, anio_norma, articulo, cita_texto)
     VALUES ($1, $2, $3, $4, $5, 'cita')`,
    [rulingId, type, number, year ?? null, article ?? null],
  );
}

function sourceIds(body: { data: Array<{ fuente_id: string }> }): string[] {
  return body.data.map(row => row.fuente_id);
}

suite("norm reading API", () => {
  let app: Express;

  beforeAll(async () => {
    await ejecutarMigraciones();
    await seedNorm({ sourceId: "parlamento-ley-100", number: 100, type: "ley" });
    await seedNorm({ sourceId: LAW.sourceId, number: LAW.number, type: "ley" });
    await seedNorm({ sourceId: DECREE.sourceId, number: DECREE.number, type: "decreto", year: DECREE.year });
    await seedNorm({ sourceId: "impo-constitucion-1967", number: null, type: "constitucion" });
    await seedArticle(LAW.sourceId, { ordinal: 2, number: "2" });
    await seedArticle(LAW.sourceId, { ordinal: 1, number: "1" });

    const lowImportance = await seedRuling({ sourceId: "bjn-baja", importance: "BAJA", date: "2024-01-01" });
    const highOld = await seedRuling({ sourceId: "bjn-alta-vieja", importance: "ALTA", date: "2018-01-01" });
    const highNew = await seedRuling({ sourceId: "bjn-alta-nueva", importance: "ALTA", date: "2023-01-01" });
    const medium = await seedRuling({ sourceId: "bjn-media", importance: "MEDIA", date: "2025-01-01" });
    await seedCitation({ rulingId: lowImportance, type: "ley", number: LAW.number });
    await seedCitation({ rulingId: highOld, type: "decreto_ley", number: LAW.number });
    await seedCitation({ rulingId: highNew, type: "ley", number: LAW.number });
    await seedCitation({ rulingId: highNew, type: "ley", number: LAW.number, article: "64" });
    await seedCitation({ rulingId: medium, type: "ley", number: LAW.number });
    await seedCitation({ rulingId: medium, type: "decreto", number: DECREE.number, year: DECREE.year, article: "3" });
    await seedCitation({ rulingId: lowImportance, type: "decreto", number: DECREE.number, year: DECREE.year - 1 });
    await seedCitation({ rulingId: highOld, type: "ley", number: DECREE.number });
    app = crearApp();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("GET /api/leyes", () => {
    it("lists the norms by law number, highest first, those without a number last", async () => {
      const response = await request(app).get("/api/leyes");

      expect(response.status).toBe(HTTP_OK);
      expect(sourceIds(response.body))
        .toEqual([LAW.sourceId, DECREE.sourceId, "parlamento-ley-100", "impo-constitucion-1967"]);
    });

    it("leaves the full text out, giving its length instead", async () => {
      const response = await request(app).get("/api/leyes");

      const law = response.body.data.find((row: { fuente_id: string }) => row.fuente_id === LAW.sourceId);
      expect(law).not.toHaveProperty("texto_completo");
      expect(law).toMatchObject({ texto_length: FULL_TEXT.length, tipo_norma: "ley", titulo: `Título de ${LAW.sourceId}` });
    });

    it("answers with the pagination envelope, skipping the earlier pages", async () => {
      const response = await request(app).get(`/api/leyes?page=${SECOND_PAGE}&pageSize=${PAGE_SIZE_TWO}`);

      expect(response.body).toMatchObject({ page: SECOND_PAGE, pageSize: PAGE_SIZE_TWO, total: NORMS, totalPages: SECOND_PAGE });
      expect(sourceIds(response.body)).toEqual(["parlamento-ley-100", "impo-constitucion-1967"]);
    });
  });

  describe("GET /api/leyes/:fuenteId", () => {
    it("returns the norm with its full text and its articles in order", async () => {
      const response = await request(app).get(`/api/leyes/${LAW.sourceId}`);

      expect(response.status).toBe(HTTP_OK);
      expect(response.body).toMatchObject({ fuente_id: LAW.sourceId, numero_ley: LAW.number, texto_completo: FULL_TEXT });
      expect(response.body.articulos).toEqual([
        { ordinal: 1, numero: "1", texto: "Texto del artículo 1", notas: null, origen_texto: "actualizado", derogado_por: null },
        { ordinal: 2, numero: "2", texto: "Texto del artículo 2", notas: null, origen_texto: "actualizado", derogado_por: null },
      ]);
    });

    it("serves the page from memory the second time, cacheable for five minutes", async () => {
      const first = await request(app).get(`/api/leyes/${DECREE.sourceId}`);
      const second = await request(app).get(`/api/leyes/${DECREE.sourceId}`);

      expect(first.headers["x-cache"]).toBe("MISS");
      expect(second.headers["x-cache"]).toBe("HIT");
      expect(second.body).toEqual(first.body);
      for (const response of [first, second]) {
        expect(response.headers["cache-control"]).toBe(`public, max-age=${CACHE_SECONDS}`);
      }
    });

    it("answers 404 for a norm that is not normalized", async () => {
      const response = await request(app).get("/api/leyes/parlamento-ley-999");

      expect(response.status).toBe(HTTP_NOT_FOUND);
      expect(response.body).toEqual({ error: "No existe esa ley en la tabla normalizada" });
    });

    it("sheds load with a 503 past the in-flight cap set by MAX_INFLIGHT_LEY", async () => {
      vi.stubEnv("MAX_INFLIGHT_LEY", "0");
      vi.resetModules();
      const { crearApp: createCappedApp } = await import("../api/server.js");

      const response = await request(createCappedApp()).get("/api/leyes/parlamento-ley-100");

      expect(response.status).toBe(HTTP_SERVICE_UNAVAILABLE);
      vi.unstubAllEnvs();
    });
  });

  describe("GET /api/leyes/:fuenteId/sentencias", () => {
    it("lists the rulings citing a law, as a law or a decree-law, by importance and then newest", async () => {
      const response = await request(app).get(`/api/leyes/${LAW.sourceId}/sentencias`);

      expect(response.status).toBe(HTTP_OK);
      expect(response.body.fuenteId).toBe(LAW.sourceId);
      expect(sourceIds(response.body)).toEqual(["bjn-alta-nueva", "bjn-alta-vieja", "bjn-media", "bjn-baja"]);
      expect(response.body.total).toBe(NORMS);
    });

    it("lists a ruling once even when it cites the norm twice, with the cited article", async () => {
      const response = await request(app).get(`/api/leyes/${LAW.sourceId}/sentencias`);

      const ruling = response.body.data.find((row: { fuente_id: string }) => row.fuente_id === "bjn-alta-nueva");
      expect(ruling.articulo_citado).toBe("64");
      expect(ruling).not.toHaveProperty("texto");
    });

    it("matches a decree by number and year, not by number alone nor as a law", async () => {
      const response = await request(app).get(`/api/leyes/${DECREE.sourceId}/sentencias`);

      expect(sourceIds(response.body)).toEqual(["bjn-media"]);
      expect(response.body.data[0].articulo_citado).toBe("3");
    });

    it("matches a law that has a year as a law, not as a decree", async () => {
      await seedNorm({ sourceId: LAW_WITH_YEAR.sourceId, number: LAW_WITH_YEAR.number, type: "ley", year: LAW_WITH_YEAR.year });
      const ruling = await seedRuling({ sourceId: "bjn-ley-con-anio", importance: "MEDIA", date: "2021-01-01" });
      await seedCitation({ rulingId: ruling, type: "ley", number: LAW_WITH_YEAR.number });

      const response = await request(app).get(`/api/leyes/${LAW_WITH_YEAR.sourceId}/sentencias`);

      expect(sourceIds(response.body)).toEqual(["bjn-ley-con-anio"]);
    });

    it("matches a decree without a year by its number, as if it were a law", async () => {
      await seedNorm({ sourceId: UNDATED_DECREE.sourceId, number: UNDATED_DECREE.number, type: "decreto" });
      const ruling = await seedRuling({ sourceId: "bjn-decreto-sin-anio", importance: "MEDIA", date: "2021-01-01" });
      await seedCitation({ rulingId: ruling, type: "ley", number: UNDATED_DECREE.number });

      const response = await request(app).get(`/api/leyes/${UNDATED_DECREE.sourceId}/sentencias`);

      expect(sourceIds(response.body)).toEqual(["bjn-decreto-sin-anio"]);
    });

    it("answers 404 for a norm that does not exist", async () => {
      const response = await request(app).get("/api/leyes/parlamento-ley-999/sentencias");

      expect(response.status).toBe(HTTP_NOT_FOUND);
      expect(response.body).toEqual({ error: "Norma no encontrada" });
    });

    it("answers a generic 500 when the database fails", async () => {
      vi.spyOn(pool, "query").mockRejectedValueOnce(new Error("connection lost"));
      vi.spyOn(console, "error").mockImplementation(() => {});

      const response = await request(app).get(`/api/leyes/${LAW.sourceId}/sentencias`);

      expect(response.status).toBe(HTTP_SERVER_ERROR);
      expect(response.body).toEqual({ error: "Error consultando jurisprudencia de la norma" });
    });
  });
});
