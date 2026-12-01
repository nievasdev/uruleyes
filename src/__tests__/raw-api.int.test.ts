/**
 * The raw-data endpoints (raw.ts): Parliament's rows and IMPO's law texts exactly as scraped
 * (R-70, R-71; CA-131, CA-132, CA-133). Runs on its own database (int-database.setup.mts).
 */
import { describe, it, expect, beforeAll } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { pool } from "../comun/db";
import { ejecutarMigraciones } from "../comun/migrations";
import { crearApp } from "../api/server";

const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;

const OLDER_YEAR = 2024;
const NEWER_YEAR = 2025;
const HTTP_OK = 200;
const HTTP_NOT_FOUND = 404;
const PARLIAMENT_ROWS = 3;
const IMPO_ROWS = 2;
const PAGE_SIZE_ONE = 1;
const PAGE_SIZE_TWO = 2;
const SECOND_PAGE = 2;
const HTML = "<html><body>Artículo 1. Texto completo.</body></html>";
const LONGER_HTML = `${HTML}${HTML}`;

async function seedParliamentRow({ sourceId, year, payload }: {
  sourceId: string;
  year: number;
  payload: Record<string, unknown>;
}): Promise<void> {
  await pool.query(
    `INSERT INTO raw_parlamento_leyes_promulgadas (fuente_id, "año_consultado", payload) VALUES ($1, $2, $3)`,
    [sourceId, year, JSON.stringify(payload)],
  );
}

async function seedImpoText(sourceId: string, html: string): Promise<void> {
  await pool.query(
    `INSERT INTO raw_impo_textos_leyes (fuente_id, url, estado, html) VALUES ($1, $2, 'completado', $3)`,
    [sourceId, `https://www.impo.com.uy/bases/leyes/${sourceId}`, html],
  );
}

suite("raw data API", () => {
  let app: Express;

  beforeAll(async () => {
    await ejecutarMigraciones();
    await seedParliamentRow({ sourceId: "parlamento-ley-1", year: OLDER_YEAR, payload: { Numero_de_Ley: "1" } });
    await seedParliamentRow({
      sourceId: "parlamento-ley-2",
      year: NEWER_YEAR,
      payload: { Numero_de_Ley: "2", Asunto: "<a>166897</a>" },
    });
    await seedParliamentRow({ sourceId: "parlamento-ley-3", year: NEWER_YEAR, payload: { Numero_de_Ley: "3" } });
    await seedImpoText("parlamento-ley-10", HTML);
    await seedImpoText("parlamento-ley-11", LONGER_HTML);
    app = crearApp();
  });

  describe("GET /api/raw/parlamento-leyes-promulgadas", () => {
    it("lists the rows newest year first, then newest row first", async () => {
      const response = await request(app).get("/api/raw/parlamento-leyes-promulgadas");

      expect(response.status).toBe(HTTP_OK);
      expect(response.body.data.map((row: { fuente_id: string }) => row.fuente_id))
        .toEqual(["parlamento-ley-3", "parlamento-ley-2", "parlamento-ley-1"]);
    });

    it("returns the payload exactly as scraped", async () => {
      const response = await request(app).get("/api/raw/parlamento-leyes-promulgadas");

      const row = response.body.data.find((each: { fuente_id: string }) => each.fuente_id === "parlamento-ley-2");
      expect(row.payload).toEqual({ Numero_de_Ley: "2", Asunto: "<a>166897</a>" });
      expect(row["año_consultado"]).toBe(NEWER_YEAR);
    });

    it("answers with the pagination envelope, skipping the rows of the earlier pages", async () => {
      const response = await request(app).get(`/api/raw/parlamento-leyes-promulgadas?page=${SECOND_PAGE}&pageSize=${PAGE_SIZE_TWO}`);

      expect(response.body).toMatchObject({
        page: SECOND_PAGE,
        pageSize: PAGE_SIZE_TWO,
        total: PARLIAMENT_ROWS,
        totalPages: SECOND_PAGE,
      });
      expect(response.body.data.map((row: { fuente_id: string }) => row.fuente_id)).toEqual(["parlamento-ley-1"]);
    });
  });

  describe("GET /api/raw/impo-textos-leyes", () => {
    it("lists the texts newest first, without the HTML but with its length", async () => {
      const response = await request(app).get("/api/raw/impo-textos-leyes");

      expect(response.status).toBe(HTTP_OK);
      expect(response.body.data).toHaveLength(IMPO_ROWS);
      const [newest, oldest] = response.body.data;
      expect(newest.fuente_id).toBe("parlamento-ley-11");
      expect(newest.html_length).toBe(LONGER_HTML.length);
      expect(oldest.html_length).toBe(HTML.length);
      expect(newest).not.toHaveProperty("html");
      expect(newest).toMatchObject({ estado: "completado", error_msg: null });
    });

    it("answers with the pagination envelope", async () => {
      const response = await request(app).get(`/api/raw/impo-textos-leyes?pageSize=${PAGE_SIZE_ONE}`);

      expect(response.body).toMatchObject({ page: 1, pageSize: PAGE_SIZE_ONE, total: IMPO_ROWS, totalPages: IMPO_ROWS });
    });
  });

  describe("GET /api/raw/impo-textos-leyes/:fuenteId", () => {
    it("returns one text with its full HTML", async () => {
      const response = await request(app).get("/api/raw/impo-textos-leyes/parlamento-ley-10");

      expect(response.status).toBe(HTTP_OK);
      expect(response.body).toMatchObject({ fuente_id: "parlamento-ley-10", html: HTML, estado: "completado" });
    });

    it("answers 404 for a law whose text was not scraped", async () => {
      const response = await request(app).get("/api/raw/impo-textos-leyes/parlamento-ley-999");

      expect(response.status).toBe(HTTP_NOT_FOUND);
      expect(response.body).toEqual({ error: "No hay texto scrapeado para ese fuente_id" });
    });
  });
});
