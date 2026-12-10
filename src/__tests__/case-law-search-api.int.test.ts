/**
 * The case-law search (case-law-search.ts): citations, AND→OR full text, filters, the filter-only
 * listing and the envelope (R-41–R-46; CA-81–CA-90). Runs on its own database
 * (int-database.setup.mts).
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import request from "supertest";
import express, { type Express } from "express";
import { pool } from "../comun/db";
import { ejecutarMigraciones } from "../comun/migrations";
import { crearApp } from "../api/server";
import { limpiarCacheBusqueda } from "../api/middleware";
import { createCaseLawSearchHandler } from "../api/buscar/case-law-search";

const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_SERVER_ERROR = 500;
const SECOND_PAGE = 2;
const PAGE_SIZE_TWO = 2;
const CITING_RULINGS = 4;
const DISMISSAL_RULINGS = 3;
const ALL_RULINGS = 5;
const RANK_DIGITS = 6;
const ALTA_WEIGHT = 1.15;
const BAJA_WEIGHT = 0.9;
const LOG_POLL_ATTEMPTS = 40;
const LOG_POLL_MS = 25;

const SEARCH = "/api/buscar/sentencias";
const DISMISSAL_TEXT = "La sentencia trata un despido abusivo del trabajador.";

interface RulingSeed {
  sourceId: string;
  court: string;
  type: string;
  importance: string;
  date: string;
  text: string;
}

interface CitationSeed {
  type: string;
  number: number;
  year?: number;
  article: string | null;
}

const LEASE = {
  sourceId: "bjn-arrendamiento", court: "Tribunal Apelaciones Civil 1º", type: "DEFINITIVA",
  importance: "ALTA", date: "2020-06-10", text: "Desalojo por falta de pago del arrendamiento rural.",
};
const DISMISSAL_BAJA = {
  sourceId: "bjn-despido-baja", court: "Suprema Corte de Justicia", type: "DEFINITIVA",
  importance: "BAJA", date: "2021-03-01", text: DISMISSAL_TEXT,
};
const ALIMONY = {
  sourceId: "bjn-pension", court: "Tribunal Apelaciones Familia 1º", type: "INTERLOCUTORIA",
  importance: "MEDIA", date: "2019-11-20", text: "Competencia en pensión alimenticia por vía incidental.",
};
const DISMISSAL_ALTA = {
  sourceId: "bjn-despido-alta", court: "Juzgado Letrado del Trabajo", type: "DEFINITIVA",
  importance: "ALTA", date: "2022-05-01", text: DISMISSAL_TEXT,
};
const DISMISSAL_MEDIA = {
  sourceId: "bjn-despido-media", court: "Tribunal Apelaciones Trabajo 2º", type: "INTERLOCUTORIA",
  importance: "MEDIA", date: "2019-02-01", text: DISMISSAL_TEXT,
};

/** Citing law 19.315: ALTA first (the newer one first), then MEDIA, then BAJA. */
const CITING_LAW_ORDER = [DISMISSAL_ALTA.sourceId, LEASE.sourceId, ALIMONY.sourceId, DISMISSAL_BAJA.sourceId];
const DISMISSAL_BY_RANK = [DISMISSAL_ALTA.sourceId, DISMISSAL_MEDIA.sourceId, DISMISSAL_BAJA.sourceId];
const NEWEST_FIRST = [
  DISMISSAL_ALTA.sourceId, DISMISSAL_BAJA.sourceId, LEASE.sourceId, ALIMONY.sourceId, DISMISSAL_MEDIA.sourceId,
];

async function seedRuling(ruling: RulingSeed): Promise<number> {
  const result = await pool.query<{ id: number }>(
    `INSERT INTO sentencias (fuente_id, numero, anio, sede, tipo, importancia, fecha_sentencia, texto)
     VALUES ($1, '1/2020', 2020, $2, $3, $4, $5, $6) RETURNING id`,
    [ruling.sourceId, ruling.court, ruling.type, ruling.importance, ruling.date, ruling.text],
  );
  return result.rows[0].id;
}

async function seedCitations(rulingId: number, citations: CitationSeed[]): Promise<void> {
  for (const citation of citations) {
    await pool.query(
      `INSERT INTO sentencias_citas (sentencia_id, tipo_norma, numero_norma, anio_norma, articulo)
       VALUES ($1, $2, $3, $4, $5)`,
      [rulingId, citation.type, citation.number, citation.year ?? null, citation.article],
    );
  }
}

const app: Express = crearApp();

function search(query: string) {
  return request(app).get(`${SEARCH}?q=${encodeURIComponent(query)}`);
}

function sourceIds(body: { data: Array<{ fuente_id: string }> }): string[] {
  return body.data.map(row => row.fuente_id);
}

async function waitForLoggedSearch(q: string): Promise<{ endpoint: string; modo: string; total: number } | undefined> {
  for (let attempt = 0; attempt < LOG_POLL_ATTEMPTS; attempt++) {
    const found = await pool.query("SELECT endpoint, modo, total FROM busquedas_log WHERE q = $1", [q]);
    if (found.rows.length > 0) return found.rows[0];
    await new Promise(resolve => setTimeout(resolve, LOG_POLL_MS));
  }
  return undefined;
}

suite("case-law search API", () => {
  beforeAll(async () => {
    await ejecutarMigraciones();
    const leaseId = await seedRuling(LEASE);
    const dismissalBajaId = await seedRuling(DISMISSAL_BAJA);
    const alimonyId = await seedRuling(ALIMONY);
    const dismissalAltaId = await seedRuling(DISMISSAL_ALTA);
    await seedRuling(DISMISSAL_MEDIA);
    await seedCitations(leaseId, [
      { type: "ley", number: 19315, article: "65" },
      { type: "ley", number: 19315, article: "64" },
      { type: "decreto_ley", number: 14219, article: null },
      { type: "decreto", number: 324, year: 2007, article: null },
    ]);
    await seedCitations(dismissalBajaId, [{ type: "ley", number: 19315, article: null }]);
    await seedCitations(alimonyId, [{ type: "ley", number: 19315, article: "10" }]);
    await seedCitations(dismissalAltaId, [{ type: "ley", number: 19315, article: null }]);
  });

  /** The search cache would answer a repeated query without running the handler. */
  beforeEach(() => {
    limpiarCacheBusqueda();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("the query", () => {
    it("answers 400 without q, and stops there", async () => {
      const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});

      const response = await request(app).get(`${SEARCH}?q=%20`);

      expect(response.status).toBe(HTTP_BAD_REQUEST);
      expect(response.body).toEqual({ error: "Falta el parámetro q (texto a buscar)" });
      expect(errorLog).not.toHaveBeenCalled();
    });

    it("answers a generic 500 when the database fails", async () => {
      vi.spyOn(pool, "query").mockRejectedValue(new Error("connection lost"));
      vi.spyOn(console, "error").mockImplementation(() => {});

      const response = await request(app).get(`${SEARCH}?q=despido`);

      expect(response.status).toBe(HTTP_SERVER_ERROR);
      expect(response.body).toEqual({ error: "Error buscando sentencias" });
    });
  });

  describe("a norm identifier finds the rulings that cite it", () => {
    it("lists each citing ruling once, by importance and then newest first", async () => {
      const response = await search("ley 19315");

      expect(response.status).toBe(HTTP_OK);
      expect(response.body).toMatchObject({ modo: "citas", total: CITING_RULINGS });
      expect(sourceIds(response.body)).toEqual(CITING_LAW_ORDER);
    });

    it("gives the lowest cited article of each ruling, or null", async () => {
      const response = await search("ley 19315");

      expect(response.body.data.map((row: { articulo_citado: string | null }) => row.articulo_citado))
        .toEqual([null, "64", "10", null]);
    });

    it("reads a bare number as a law", async () => {
      const response = await search("19315");

      expect(response.body.modo).toBe("citas");
      expect(sourceIds(response.body)).toEqual(CITING_LAW_ORDER);
    });

    it("finds a decree-law by its number", async () => {
      const response = await search("ley 14219");

      expect(sourceIds(response.body)).toEqual([LEASE.sourceId]);
    });

    it("finds a decree by its number and year", async () => {
      const response = await search("decreto 324/2007");

      expect(response.body.modo).toBe("citas");
      expect(sourceIds(response.body)).toEqual([LEASE.sourceId]);
    });

    it("does not take a decree with another year", async () => {
      const response = await search("decreto 324/2008");

      expect(response.body).toMatchObject({ modo: "citas", total: 0, data: [] });
    });

    it("paginates the citing rulings", async () => {
      const response = await search("ley 19315").query({ page: SECOND_PAGE, pageSize: PAGE_SIZE_TWO });

      expect(response.body).toMatchObject({ page: SECOND_PAGE, pageSize: PAGE_SIZE_TWO, total: CITING_RULINGS, totalPages: SECOND_PAGE });
      expect(sourceIds(response.body)).toEqual([ALIMONY.sourceId, DISMISSAL_BAJA.sourceId]);
    });

    it("applies the filters", async () => {
      const response = await search("ley 19315").query({ importancia: "ALTA" });

      expect(sourceIds(response.body)).toEqual([DISMISSAL_ALTA.sourceId, LEASE.sourceId]);
    });

    it("applies the date range of the query", async () => {
      const response = await search("ley 19315 después de 2020");

      expect(sourceIds(response.body)).toEqual([DISMISSAL_ALTA.sourceId, DISMISSAL_BAJA.sourceId]);
    });
  });

  describe("text is searched AND first, then OR", () => {
    it("finds the ruling with every term, with a highlighted fragment", async () => {
      const response = await search("arrendamiento rural");

      expect(response.body).toMatchObject({ modo: "and", total: 1 });
      expect(sourceIds(response.body)).toEqual([LEASE.sourceId]);
      expect(response.body.data[0].fragmento).toContain("<b>arrendamiento</b>");
    });

    it("falls back to OR when no ruling has every term", async () => {
      const response = await search("arrendamiento despido");

      expect(response.body).toMatchObject({ modo: "or", total: DISMISSAL_RULINGS + 1 });
    });

    it("stays in AND with nothing found when there is no OR to try", async () => {
      const response = await search("usucapión");

      expect(response.body).toMatchObject({ modo: "and", total: 0, data: [] });
    });

    it("ranks equally relevant rulings by importance: ALTA × 1.15, MEDIA × 1, BAJA × 0.9", async () => {
      const response = await search("despido");
      const [alta, media, baja] = response.body.data.map((row: { rank: number }) => row.rank);

      expect(sourceIds(response.body)).toEqual(DISMISSAL_BY_RANK);
      expect(alta / media).toBeCloseTo(ALTA_WEIGHT, RANK_DIGITS);
      expect(baja / media).toBeCloseTo(BAJA_WEIGHT, RANK_DIGITS);
    });

    it("paginates the hits", async () => {
      const response = await search("despido").query({ page: SECOND_PAGE, pageSize: PAGE_SIZE_TWO });

      expect(response.body).toMatchObject({ total: DISMISSAL_RULINGS, totalPages: SECOND_PAGE });
      expect(sourceIds(response.body)).toEqual([DISMISSAL_BAJA.sourceId]);
    });
  });

  describe("the filters", () => {
    it("filters by importance, in any case", async () => {
      const response = await search("despido").query({ importancia: "baja" });

      expect(sourceIds(response.body)).toEqual([DISMISSAL_BAJA.sourceId]);
    });

    it("filters by type, in any case", async () => {
      const response = await search("despido").query({ tipo: "interlocutoria" });

      expect(sourceIds(response.body)).toEqual([DISMISSAL_MEDIA.sourceId]);
    });

    it("filters by court, by containment and in any case", async () => {
      const response = await search("despido").query({ sede: "SUPREMA" });

      expect(sourceIds(response.body)).toEqual([DISMISSAL_BAJA.sourceId]);
    });

    it.each(["%", "_"])("takes %s in the court literally", async (wildcard) => {
      const response = await search("despido").query({ sede: wildcard });

      expect(response.body.total).toBe(0);
    });

    it("keeps the rulings after the year of 'después de'", async () => {
      const response = await search("despido después de 2021");

      expect(sourceIds(response.body)).toEqual([DISMISSAL_ALTA.sourceId]);
    });

    it("keeps the rulings before the year of 'antes de'", async () => {
      const response = await search("despido antes de 2020");

      expect(sourceIds(response.body)).toEqual([DISMISSAL_MEDIA.sourceId]);
    });
  });

  /** After the 400 nothing else runs: anything that did would end up logged as an error. */
  describe("invalid filters", () => {
    beforeEach(() => {
      vi.spyOn(console, "error").mockImplementation(() => {});
    });

    it("answers 400 for an unknown importance, and stops there", async () => {
      const response = await search("despido").query({ importancia: "banana" });

      expect(response.status).toBe(HTTP_BAD_REQUEST);
      expect(response.body).toEqual({ error: "Parámetro importancia inválido (usar: ALTA|MEDIA|BAJA)" });
      expect(console.error).not.toHaveBeenCalled();
    });

    it("answers 400 for an unknown type, and stops there", async () => {
      const response = await search("despido").query({ tipo: "banana" });

      expect(response.status).toBe(HTTP_BAD_REQUEST);
      expect(response.body).toEqual({ error: "Parámetro tipo inválido (usar: DEFINITIVA|INTERLOCUTORIA)" });
      expect(console.error).not.toHaveBeenCalled();
    });
  });

  describe("filters alone list rulings", () => {
    it("lists the rulings in the date range, newest first", async () => {
      const response = await search("después de 2020");

      expect(response.body.modo).toBe("filtros");
      expect(sourceIds(response.body)).toEqual([DISMISSAL_ALTA.sourceId, DISMISSAL_BAJA.sourceId]);
    });

    it("applies the query-string filters too", async () => {
      const response = await search("después de 2020").query({ importancia: "BAJA" });

      expect(sourceIds(response.body)).toEqual([DISMISSAL_BAJA.sourceId]);
    });

    it("lists every ruling for a decree without a year (observed behavior to confirm)", async () => {
      const response = await search("decreto 242");

      expect(response.body).toMatchObject({ modo: "filtros", total: ALL_RULINGS });
      expect(sourceIds(response.body)).toEqual(NEWEST_FIRST);
    });
  });

  describe("the envelope", () => {
    it("answers like the norm search, never as an exact phrase", async () => {
      const response = await search("despido después de 2021");

      expect(response.body).toMatchObject({
        q: "despido después de 2021",
        modo: "and",
        frase_exacta: false,
        filtros: { fecha_desde: "2022-01-01", fecha_hasta: null },
        page: 1,
        total: 1,
        totalPages: 1,
      });
    });

    it("answers one empty page when nothing matches", async () => {
      const response = await search("usucapión");

      expect(response.body).toMatchObject({ data: [], total: 0, totalPages: 1 });
    });
  });

  describe("the search log", () => {
    it("logs the public search with its mode and total", async () => {
      const q = "despido abusivo";

      await search(q);

      expect(await waitForLoggedSearch(q)).toEqual({ endpoint: "sentencias", modo: "and", total: DISMISSAL_RULINGS });
    });

    it("does not log when the handler is told not to", async () => {
      const q = "despido trabajador";
      const unlogged = express().get(SEARCH, createCaseLawSearchHandler(false));

      const response = await request(unlogged).get(SEARCH).query({ q });
      // The log is fire-and-forget: once a later logged search shows up, an earlier one would have too.
      await search("despido sentencia");
      await waitForLoggedSearch("despido sentencia");

      expect(response.body.total).toBe(DISMISSAL_RULINGS);
      expect(await pool.query("SELECT 1 FROM busquedas_log WHERE q = $1", [q])).toMatchObject({ rowCount: 0 });
    });
  });
});
