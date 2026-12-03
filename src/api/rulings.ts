/**
 * Reading rulings: `/api/sentencias*` — the list with its filters and a ruling's page with its
 * citations (R-68, R-69). The search (`/api/buscar/sentencias`) lives in buscar/. The JSON field
 * names are the database columns; they are renamed with the rest of the HTTP contract at the end
 * of the refactor.
 */
import express from "express";
import { pool } from "../comun/db";
import { paginated, parsePagination, type PageRequest } from "./pagination";
import {
  CACHE_LEY_TTL_MS as PAGE_CACHE_TTL_MS,
  limitarSentencia as limitRulingQueries,
  CAMPOS_SENTENCIA_LISTA as RULING_LIST_COLUMNS,
  filtrosSentencias as addRulingFilters,
} from "./server-comun";

export const rulingsRouter = express.Router();

const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_SERVER_ERROR = 500;
const MS_PER_SECOND = 1000;

/** Never `s.*`: it would carry `tsv` and the 384-float `embedding`, which the client never sees. */
const RULING_PAGE_COLUMNS = `
  s.id, s.fuente_id, s.numero, s.anio, s.sede, s.tipo, s.importancia,
  s.fecha_sentencia, s.iue, s.procedimiento, s.materias, s.firmantes,
  s.redactores, s.descriptores, s.descriptores_texto, s.resumen, s.texto,
  length(s.texto) AS texto_length, s.fecha_normalizacion`;

const INVALID_YEAR = Symbol("invalid year");

interface ListFilter {
  where: string;
  params: unknown[];
}

// Stryker disable next-line StringLiteral: Express treats "" and "/" as the same route
rulingsRouter.get("/", async (req, res) => {
  const filter = buildListFilter(req, res);
  if (filter === null) return;
  try {
    res.json(await listRulings(filter, parsePagination(req.query)));
  } catch (error) {
    console.error(error);
    res.status(HTTP_SERVER_ERROR).json({ error: "Error consultando sentencias" });
  }
});

/** A ruling with its full text and its citations; 404 if it does not exist. Cacheable by HTTP. */
rulingsRouter.get("/:fuenteId", limitRulingQueries, async (req, res) => {
  try {
    const ruling = await findRuling(String(req.params.fuenteId));
    if (ruling === undefined) {
      res.status(HTTP_NOT_FOUND).json({ error: "Sentencia no encontrada" });
      return;
    }
    res.set("Cache-Control", `public, max-age=${Math.floor(PAGE_CACHE_TTL_MS / MS_PER_SECOND)}`);
    res.json(ruling);
  } catch (error) {
    console.error(error);
    res.status(HTTP_SERVER_ERROR).json({ error: "Error consultando la sentencia" });
  }
});

/** The WHERE of the list from `sede`, `importancia`, `tipo` and `anio`; null once it answered 400. */
function buildListFilter(req: express.Request, res: express.Response): ListFilter | null {
  const params: unknown[] = [];
  const clauses = addRulingFilters(req, res, params);
  if (clauses === null) return null;
  const year = parseYear(req.query.anio);
  if (year === INVALID_YEAR) {
    res.status(HTTP_BAD_REQUEST).json({ error: "Parámetro anio inválido" });
    return null;
  }
  if (year !== undefined) {
    params.push(year);
    clauses.push(`s.anio = $${params.length}`);
  }
  return { where: clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "", params };
}

/** `anio` read as the integer it starts with; undefined when it is absent. */
function parseYear(raw: unknown): number | undefined | typeof INVALID_YEAR {
  if (raw === undefined) return undefined;
  const year = Number.parseInt(String(raw), 10);
  return Number.isInteger(year) ? year : INVALID_YEAR;
}

/** The filtered rulings, newest first (the later one first on the same date), undated last. */
async function listRulings({ where, params }: ListFilter, { page, pageSize }: PageRequest) {
  const pageParams = [...params, pageSize, (page - 1) * pageSize];
  const [rows, count] = await Promise.all([
    pool.query(
      `SELECT ${RULING_LIST_COLUMNS} FROM sentencias s ${where}
       ORDER BY s.fecha_sentencia DESC NULLS LAST, s.id DESC
       LIMIT $${pageParams.length - 1} OFFSET $${pageParams.length}`,
      pageParams,
    ),
    pool.query<{ total: number }>(`SELECT count(*)::int AS total FROM sentencias s ${where}`, params),
  ]);
  return paginated({ data: rows.rows, total: count.rows[0].total, page, pageSize });
}

async function findRuling(sourceId: string) {
  const found = await pool.query<{ id: number }>(
    `SELECT ${RULING_PAGE_COLUMNS} FROM sentencias s WHERE s.fuente_id = $1`,
    [sourceId],
  );
  if (found.rows.length === 0) return undefined;
  const citations = await pool.query(
    `SELECT c.tipo_norma, c.numero_norma, c.anio_norma, c.codigo, c.articulo, c.cita_texto
     FROM sentencias_citas c WHERE c.sentencia_id = $1 ORDER BY c.id`,
    [found.rows[0].id],
  );
  return { ...found.rows[0], citas: citations.rows };
}
