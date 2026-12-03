/**
 * The ruling-reading endpoints (rulings.ts): the ruling list with its filters and a ruling's page
 * with its citations (R-68, R-69; CA-124, CA-125, CA-126, CA-127, CA-128, CA-134). Runs on its own
 * database (int-database.setup.mts).
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { pool } from "../comun/db";
import { ejecutarMigraciones } from "../comun/migrations";
import { crearApp } from "../api/server";

const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_SERVER_ERROR = 500;
const PAGE_SIZE_TWO = 2;
const PAGE_SIZE_ONE = 1;
const SECOND_PAGE = 2;
const RULINGS = 4;
const APPEAL_COURT_RULINGS = 2;
const CACHE_SECONDS = 300;
const RULING_TEXT = "El Tribunal confirma la sentencia de desalojo.";

interface RulingSeed {
  sourceId: string;
  year: number;
  court: string;
  type: string | null;
  importance: string | null;
  date: string | null;
}

/** Seeded in this order, so on the same date the later one (higher id) comes first. */
const SUPREME_COURT = {
  sourceId: "bjn-suprema", year: 2022, court: "Suprema Corte de Justicia",
  type: "DEFINITIVA", importance: "ALTA", date: "2022-05-01",
};
const SAME_DATE_LATER = {
  sourceId: "bjn-apelaciones-civil", year: 2022, court: "Tribunal Apelaciones Civil 1º",
  type: "INTERLOCUTORIA", importance: "MEDIA", date: "2022-05-01",
};
const OLDER = {
  sourceId: "bjn-apelaciones-familia", year: 2020, court: "Tribunal Apelaciones Familia 2º",
  type: "DEFINITIVA", importance: "BAJA", date: "2020-01-01",
};
const UNDATED = {
  sourceId: "bjn-sin-fecha", year: 2021, court: "Juzgado Letrado de Paysandú",
  type: null, importance: null, date: null,
};
const NEWEST_FIRST = [SAME_DATE_LATER.sourceId, SUPREME_COURT.sourceId, OLDER.sourceId, UNDATED.sourceId];

const LIST_COLUMNS = [
  "anio", "descriptores", "fecha_sentencia", "fuente_id", "id", "importancia", "iue", "materias",
  "numero", "procedimiento", "redactores", "resumen", "sede", "texto_length", "tipo",
];
const PAGE_COLUMNS = [
  "anio", "citas", "descriptores", "descriptores_texto", "fecha_normalizacion", "fecha_sentencia",
  "firmantes", "fuente_id", "id", "importancia", "iue", "materias", "numero", "procedimiento",
  "redactores", "resumen", "sede", "texto", "texto_length", "tipo",
];

async function seedRuling(ruling: RulingSeed): Promise<number> {
  const result = await pool.query<{ id: number }>(
    `INSERT INTO sentencias (fuente_id, numero, anio, sede, tipo, importancia, fecha_sentencia, texto)
     VALUES ($1, '1/2020', $2, $3, $4, $5, $6, $7) RETURNING id`,
    [ruling.sourceId, ruling.year, ruling.court, ruling.type, ruling.importance, ruling.date, RULING_TEXT],
  );
  return result.rows[0].id;
}

async function seedCitation(rulingId: number, citation: { type: string; number: number; article: string | null }): Promise<void> {
  await pool.query(
    `INSERT INTO sentencias_citas (sentencia_id, tipo_norma, numero_norma, articulo, cita_texto)
     VALUES ($1, $2, $3, $4, 'cita')`,
    [rulingId, citation.type, citation.number, citation.article],
  );
}

function sourceIds(body: { data: Array<{ fuente_id: string }> }): string[] {
  return body.data.map(row => row.fuente_id);
}

suite("ruling reading API", () => {
  const app: Express = crearApp();

  beforeAll(async () => {
    await ejecutarMigraciones();
    const supremeCourtId = await seedRuling(SUPREME_COURT);
    await seedRuling(SAME_DATE_LATER);
    await seedRuling(OLDER);
    await seedRuling(UNDATED);
    await seedCitation(supremeCourtId, { type: "ley", number: 19315, article: "64" });
    await seedCitation(supremeCourtId, { type: "decreto_ley", number: 14219, article: null });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("GET /api/sentencias: the list", () => {
    it("lists the rulings newest first, the later one first on the same date, undated last", async () => {
      const response = await request(app).get("/api/sentencias");

      expect(response.status).toBe(HTTP_OK);
      expect(sourceIds(response.body)).toEqual(NEWEST_FIRST);
    });

    it("leaves the text out, giving its length instead", async () => {
      const response = await request(app).get("/api/sentencias");

      expect(Object.keys(response.body.data[0]).sort()).toEqual(LIST_COLUMNS);
      expect(response.body.data[0].texto_length).toBe(RULING_TEXT.length);
    });

    it("answers with the pagination envelope, skipping the earlier pages", async () => {
      const response = await request(app).get(`/api/sentencias?page=${SECOND_PAGE}&pageSize=${PAGE_SIZE_TWO}`);

      expect(response.body).toMatchObject({ page: SECOND_PAGE, pageSize: PAGE_SIZE_TWO, total: RULINGS, totalPages: SECOND_PAGE });
      expect(sourceIds(response.body)).toEqual([OLDER.sourceId, UNDATED.sourceId]);
    });

    it("answers one empty page when nothing matches", async () => {
      const response = await request(app).get("/api/sentencias?anio=1990");

      expect(response.body).toMatchObject({ data: [], total: 0, totalPages: 1 });
    });

    it("answers a generic 500 when the database fails", async () => {
      vi.spyOn(pool, "query").mockRejectedValueOnce(new Error("connection lost"));
      vi.spyOn(console, "error").mockImplementation(() => {});

      const response = await request(app).get("/api/sentencias");

      expect(response.status).toBe(HTTP_SERVER_ERROR);
      expect(response.body).toEqual({ error: "Error consultando sentencias" });
    });
  });

  describe("GET /api/sentencias: the filters", () => {
    it("filters by importance, in any case", async () => {
      const response = await request(app).get("/api/sentencias?importancia=alta");

      expect(sourceIds(response.body)).toEqual([SUPREME_COURT.sourceId]);
    });

    it("filters by type", async () => {
      const response = await request(app).get("/api/sentencias?tipo=INTERLOCUTORIA");

      expect(sourceIds(response.body)).toEqual([SAME_DATE_LATER.sourceId]);
    });

    it("filters by year", async () => {
      const response = await request(app).get(`/api/sentencias?anio=${OLDER.year}`);

      expect(sourceIds(response.body)).toEqual([OLDER.sourceId]);
    });

    it("reads the year as the integer it starts with", async () => {
      const response = await request(app).get(`/api/sentencias?anio=${UNDATED.year}abc`);

      expect(sourceIds(response.body)).toEqual([UNDATED.sourceId]);
    });

    it("filters by court, by containment and in any case", async () => {
      const response = await request(app).get("/api/sentencias?sede=APELACIONES");

      expect(sourceIds(response.body)).toEqual([SAME_DATE_LATER.sourceId, OLDER.sourceId]);
    });

    it("combines the filters", async () => {
      const response = await request(app).get(`/api/sentencias?anio=${SAME_DATE_LATER.year}&importancia=MEDIA`);

      expect(sourceIds(response.body)).toEqual([SAME_DATE_LATER.sourceId]);
    });

    it("paginates the filtered rulings", async () => {
      const response = await request(app).get(`/api/sentencias?sede=apelaciones&page=${SECOND_PAGE}&pageSize=${PAGE_SIZE_ONE}`);

      expect(response.body).toMatchObject({ total: APPEAL_COURT_RULINGS, totalPages: SECOND_PAGE });
      expect(sourceIds(response.body)).toEqual([OLDER.sourceId]);
    });
  });

  /** After the 400 nothing else runs: anything that did would end up logged as an error. */
  describe("GET /api/sentencias: invalid filters", () => {
    beforeEach(() => {
      vi.spyOn(console, "error").mockImplementation(() => {});
    });

    it("answers 400 for a year that is not a number, and stops there", async () => {
      const response = await request(app).get("/api/sentencias?anio=abc");

      expect(response.status).toBe(HTTP_BAD_REQUEST);
      expect(response.body).toEqual({ error: "Parámetro anio inválido" });
      expect(console.error).not.toHaveBeenCalled();
    });

    it("answers 400 for an unknown importance, and stops there", async () => {
      const response = await request(app).get("/api/sentencias?importancia=banana");

      expect(response.status).toBe(HTTP_BAD_REQUEST);
      expect(response.body).toEqual({ error: "Parámetro importancia inválido (usar: ALTA|MEDIA|BAJA)" });
      expect(console.error).not.toHaveBeenCalled();
    });

    it("answers 400 for an unknown type, and stops there", async () => {
      const response = await request(app).get("/api/sentencias?tipo=xxx");

      expect(response.status).toBe(HTTP_BAD_REQUEST);
      expect(response.body).toEqual({ error: "Parámetro tipo inválido (usar: DEFINITIVA|INTERLOCUTORIA)" });
      expect(console.error).not.toHaveBeenCalled();
    });
  });

  describe("GET /api/sentencias/:fuenteId: a ruling's page", () => {
    it("returns the ruling with its full text, without the search vector nor the embedding", async () => {
      const response = await request(app).get(`/api/sentencias/${SUPREME_COURT.sourceId}`);

      expect(response.status).toBe(HTTP_OK);
      expect(Object.keys(response.body).sort()).toEqual(PAGE_COLUMNS);
      expect(response.body).toMatchObject({ fuente_id: SUPREME_COURT.sourceId, texto: RULING_TEXT, texto_length: RULING_TEXT.length });
    });

    it("lists its citations in the order they were stored", async () => {
      const response = await request(app).get(`/api/sentencias/${SUPREME_COURT.sourceId}`);

      expect(response.body.citas).toEqual([
        { tipo_norma: "ley", numero_norma: 19315, anio_norma: null, codigo: null, articulo: "64", cita_texto: "cita" },
        { tipo_norma: "decreto_ley", numero_norma: 14219, anio_norma: null, codigo: null, articulo: null, cita_texto: "cita" },
      ]);
    });

    it("lets browsers and the CDN keep it for five minutes", async () => {
      const response = await request(app).get(`/api/sentencias/${SUPREME_COURT.sourceId}`);

      expect(response.headers["cache-control"]).toBe(`public, max-age=${CACHE_SECONDS}`);
    });

    it("answers 404 for a ruling that does not exist", async () => {
      const response = await request(app).get("/api/sentencias/bjn-no-existe");

      expect(response.status).toBe(HTTP_NOT_FOUND);
      expect(response.body).toEqual({ error: "Sentencia no encontrada" });
    });

    it("answers a generic 500 when the database fails", async () => {
      vi.spyOn(pool, "query").mockRejectedValueOnce(new Error("connection lost"));
      vi.spyOn(console, "error").mockImplementation(() => {});

      const response = await request(app).get(`/api/sentencias/${SUPREME_COURT.sourceId}`);

      expect(response.status).toBe(HTTP_SERVER_ERROR);
      expect(response.body).toEqual({ error: "Error consultando la sentencia" });
    });
  });
});
