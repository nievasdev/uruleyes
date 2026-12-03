/**
 * Reading normalized norms: `/api/leyes*` — the list, a norm's page with its articles, and the
 * rulings that cite a norm (R-64, R-65, R-66, R-67). The JSON field names are the database
 * columns; they are renamed with the rest of the HTTP contract at the end of the refactor.
 */
import express from "express";
import { pool } from "../comun/db";
import { crearLimitador as createInFlightLimiter } from "./middleware";
import { paginated, parsePagination } from "./pagination";
import {
  intEnv,
  CACHE_LEY_TTL_MS as PAGE_CACHE_TTL_MS,
  servirLeyCacheada as serveCachedPage,
  leyCacheSet as cachePage,
  limitarSentencia as limitRulingQueries,
  CAMPOS_SENTENCIA_LISTA as RULING_LIST_COLUMNS,
} from "./server-comun";

export const lawsRouter = express.Router();

/**
 * Back-pressure on a norm's page: the other high-volume route of the frontend, and the one that
 * flooded the PostgreSQL pool under overload without a cap (see "Load testing" in
 * docs/technical/testing.md).
 */
const DEFAULT_MAX_IN_FLIGHT_PAGES = 200;
const limitPageQueries = createInFlightLimiter(intEnv("MAX_INFLIGHT_LEY", DEFAULT_MAX_IN_FLIGHT_PAGES));

const HTTP_NOT_FOUND = 404;
const HTTP_SERVER_ERROR = 500;
const MS_PER_SECOND = 1000;
/** Cited rulings are cut here, after ordering, so a heavily cited norm keeps its ALTA rulings. */
const MAX_CITING_RULINGS = 50;

const NORM_COLUMNS = `id, fuente_id, numero_ley, tipo_norma, anio_norma, titulo, resumen, temas,
  fecha_promulgacion, fecha_publicacion, firmantes, acceso, vigencia, derogada_por`;

/** The norms by law number, highest first, without their full text (its length instead). */
// Stryker disable next-line StringLiteral: Express treats "" and "/" as the same route
lawsRouter.get("/", async (req, res) => {
  const { page, pageSize } = parsePagination(req.query);
  const [rows, count] = await Promise.all([
    pool.query(
      `SELECT ${NORM_COLUMNS}, fecha_normalizacion, length(texto_completo) AS texto_length
       FROM leyes
       ORDER BY numero_ley DESC NULLS LAST
       LIMIT $1 OFFSET $2`,
      [pageSize, (page - 1) * pageSize],
    ),
    pool.query<{ total: number }>(`SELECT count(*)::int AS total FROM leyes`),
  ]);
  res.json(paginated({ data: rows.rows, total: count.rows[0].total, page, pageSize }));
});

/** A norm with its full text and its articles in order; 404 if it is not normalized. Cached. */
lawsRouter.get("/:fuenteId", serveCachedPage, limitPageQueries, async (req, res) => {
  const sourceId = String(req.params.fuenteId);
  const [norm, articles] = await Promise.all([
    pool.query(`SELECT ${NORM_COLUMNS}, texto_completo, fecha_normalizacion FROM leyes WHERE fuente_id = $1`, [sourceId]),
    pool.query(
      `SELECT ordinal, numero, texto, notas, origen_texto, derogado_por
       FROM leyes_articulos WHERE fuente_id = $1 ORDER BY ordinal`,
      [sourceId],
    ),
  ]);
  if (norm.rows.length === 0) {
    res.status(HTTP_NOT_FOUND).json({ error: "No existe esa ley en la tabla normalizada" });
    return;
  }
  const body = { ...norm.rows[0], articulos: articles.rows };
  cachePage(sourceId, body);
  res.set("Cache-Control", `public, max-age=${Math.floor(PAGE_CACHE_TTL_MS / MS_PER_SECOND)}`);
  res.set("X-Cache", "MISS");
  res.json(body);
});

/**
 * The rulings citing a norm: laws and decree-laws by number, decrees by number and year. Each ruling
 * once, with the cited article, by curated importance and then newest.
 */
lawsRouter.get("/:fuenteId/sentencias", limitRulingQueries, async (req, res) => {
  try {
    const norm = await pool.query<{ numero_ley: number; tipo_norma: string; anio_norma: number | null }>(
      `SELECT numero_ley, tipo_norma, anio_norma FROM leyes WHERE fuente_id = $1`,
      [req.params.fuenteId],
    );
    if (norm.rows.length === 0) {
      res.status(HTTP_NOT_FOUND).json({ error: "Norma no encontrada" });
      return;
    }
    const rulings = await citingRulings(norm.rows[0]);
    res.json({ fuenteId: String(req.params.fuenteId), total: rulings.length, data: rulings });
  } catch (error) {
    console.error(error);
    res.status(HTTP_SERVER_ERROR).json({ error: "Error consultando jurisprudencia de la norma" });
  }
});

async function citingRulings(norm: { numero_ley: number; tipo_norma: string; anio_norma: number | null }) {
  const isDatedDecree = norm.tipo_norma === "decreto" && norm.anio_norma !== null;
  const citation = isDatedDecree
    ? { where: `c.tipo_norma = 'decreto' AND c.numero_norma = $1 AND c.anio_norma = $2`, params: [norm.numero_ley, norm.anio_norma] }
    : { where: `c.tipo_norma IN ('ley', 'decreto_ley') AND c.numero_norma = $1`, params: [norm.numero_ley] };
  // DISTINCT ON (s.id) needs the inner ORDER BY to start with s.id, so the real order is applied outside.
  const result = await pool.query(
    `SELECT * FROM (
       SELECT DISTINCT ON (s.id) ${RULING_LIST_COLUMNS}, c.articulo AS articulo_citado
       FROM sentencias s JOIN sentencias_citas c ON c.sentencia_id = s.id
       WHERE ${citation.where}
       ORDER BY s.id DESC, c.articulo NULLS LAST
     ) t
     ORDER BY CASE t.importancia WHEN 'ALTA' THEN 0 WHEN 'MEDIA' THEN 1 WHEN 'BAJA' THEN 2 ELSE 3 END,
              t.fecha_sentencia DESC NULLS LAST
     LIMIT ${MAX_CITING_RULINGS}`,
    citation.params,
  );
  return result.rows;
}
