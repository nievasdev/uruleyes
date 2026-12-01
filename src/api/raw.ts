/**
 * Read-only access to the raw tables, rows exactly as scraped: `/api/raw/*` (R-70, R-71).
 * The JSON field names are the database columns; they are renamed with the rest of the HTTP
 * contract at the end of the refactor, not here.
 */
import express from "express";
import { pool } from "../comun/db";
import { paginated, parsePagination } from "./pagination";

export const rawRouter = express.Router();

const HTTP_NOT_FOUND = 404;

/** One page of a raw table: `rowsSql` takes `$1` = limit and `$2` = offset. */
async function listPage(query: express.Request["query"], { rowsSql, countSql }: { rowsSql: string; countSql: string }) {
  const { page, pageSize } = parsePagination(query);
  const [rows, count] = await Promise.all([
    pool.query(rowsSql, [pageSize, (page - 1) * pageSize]),
    pool.query<{ total: number }>(countSql),
  ]);
  return paginated({ data: rows.rows, total: count.rows[0].total, page, pageSize });
}

/** Parliament's listing, newest year first and then newest row first; the payload untouched. */
rawRouter.get("/parlamento-leyes-promulgadas", async (req, res) => {
  res.json(await listPage(req.query, {
    rowsSql: `SELECT id, fuente_id, año_consultado, fecha_scraping, payload
              FROM raw_parlamento_leyes_promulgadas
              ORDER BY año_consultado DESC, id DESC
              LIMIT $1 OFFSET $2`,
    countSql: `SELECT count(*)::int AS total FROM raw_parlamento_leyes_promulgadas`,
  }));
});

/** IMPO law texts, newest first, without the HTML (tens of KB per row) but with its length. */
rawRouter.get("/impo-textos-leyes", async (req, res) => {
  res.json(await listPage(req.query, {
    rowsSql: `SELECT id, fuente_id, url, estado, error_msg, fecha_scraping, length(html) AS html_length
              FROM raw_impo_textos_leyes
              ORDER BY id DESC
              LIMIT $1 OFFSET $2`,
    countSql: `SELECT count(*)::int AS total FROM raw_impo_textos_leyes`,
  }));
});

/** One IMPO law text with its full HTML, by source id; 404 until it is scraped. */
rawRouter.get("/impo-textos-leyes/:fuenteId", async (req, res) => {
  const result = await pool.query(
    `SELECT id, fuente_id, url, estado, html, error_msg, fecha_scraping
     FROM raw_impo_textos_leyes
     WHERE fuente_id = $1`,
    [req.params.fuenteId],
  );
  if (result.rows.length === 0) {
    res.status(HTTP_NOT_FOUND).json({ error: "No hay texto scrapeado para ese fuente_id" });
    return;
  }
  res.json(result.rows[0]);
});
