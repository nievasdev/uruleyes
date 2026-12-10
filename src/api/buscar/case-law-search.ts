/**
 * The case-law search, `/api/buscar/sentencias` (R-41–R-46): a norm identifier lists the rulings
 * that cite it, text goes through full-text search AND first and then OR, and filters alone list
 * the rulings newest first. Every mode orders and ranks in SQL, so there is no pure core. The JSON
 * field names are the database columns; they are renamed with the rest of the HTTP contract at the
 * end of the refactor.
 */
import express from "express";
import { pool } from "../../comun/db";
import { paginated, parsePagination, type PageRequest, type Paginated } from "../pagination";
import { parseRulingFilters, withConditions, type Condition, type RulingFilter } from "../ruling-filters";
import { listRulings } from "../rulings";
import { interpretarQuery as interpretQuery, type QueryInterpretada as QueryInterpretation } from "./interpretar";
import {
  registrarBusqueda as logSearch,
  parseQ as parseQuery,
  CAMPOS_SENTENCIA_LISTA as RULING_LIST_COLUMNS,
  corregirTypos as correctTypos,
  planificarTsquery as planTsquery,
  metaBusqueda as describeSearch,
} from "../server-comun";

const HTTP_BAD_REQUEST = 400;
const HTTP_SERVER_ERROR = 500;
/** The rank is weighted by the importance the Judiciary assigned: an editorial signal. */
const IMPORTANCE_WEIGHT = "CASE s.importancia WHEN 'ALTA' THEN 1.15 WHEN 'BAJA' THEN 0.9 ELSE 1.0 END";

type TsqueryFunction = "to_tsquery" | "websearch_to_tsquery";

interface SearchResult {
  mode: "citas" | "filtros" | "and" | "or";
  results: Paginated<unknown>;
}

interface RulingSearch {
  interpretation: QueryInterpretation;
  filter: RulingFilter;
}

interface TextQuery {
  tsqueryFunction: TsqueryFunction;
  text: string;
  orText: string | null;
}

interface TextSearch {
  tsqueryFunction: TsqueryFunction;
  text: string;
  filter: RulingFilter;
}

/** `logsSearch` is false for the admin diagnostic channel, so testing never reaches the log. */
export function createCaseLawSearchHandler(logsSearch: boolean): express.RequestHandler {
  return async (req, res) => {
    const q = parseQuery(req, res);
    if (q === null) return;
    const filter = parseRulingFilters(req.query);
    if ("error" in filter) {
      res.status(HTTP_BAD_REQUEST).json({ error: filter.error });
      return;
    }
    try {
      const interpretation = await interpretQuery(q, correctTypos);
      const { mode, results } = await searchRulings({ interpretation, filter }, parsePagination(req.query));
      res.json({ ...(await describeSearch(q, interpretation, mode, false)), ...results });
      if (logsSearch) logSearch(req, "sentencias", q, mode, results.total);
    } catch (error) {
      console.error(error);
      res.status(HTTP_SERVER_ERROR).json({ error: "Error buscando sentencias" });
    }
  };
}

/** The date range the interpreter found in the query ("después de 2020") filters the ruling date. */
function withDateRange(filter: RulingFilter, { fechaDesde, fechaHasta }: QueryInterpretation): RulingFilter {
  const range: Condition[] = [
    { test: "s.fecha_sentencia >=", value: fechaDesde },
    { test: "s.fecha_sentencia <=", value: fechaHasta },
  ];
  return withConditions(filter, range.filter(bound => bound.value !== null));
}

async function searchRulings({ interpretation, filter: requested }: RulingSearch, page: PageRequest): Promise<SearchResult> {
  const filter = withDateRange(requested, interpretation);
  const citations = citationConditions(interpretation);
  if (citations.length > 0) {
    return { mode: "citas", results: await listCitingRulings(withConditions(filter, citations), page) };
  }
  const textQuery = planTextQuery(interpretation);
  if (textQuery === null) return { mode: "filtros", results: await listRulings(filter, page) };
  return searchText({ ...textQuery, filter }, page);
}

/** The terms left in the query, as tsqueries; null when only filters are left. */
function planTextQuery(interpretation: QueryInterpretation): TextQuery | null {
  const plan = planTsquery(interpretation);
  if (plan.fn === null) return null;
  // The planner always gives the text along with the function; its type does not say so yet.
  return { tsqueryFunction: plan.fn, text: plan.texto as string, orText: plan.textoOr };
}

/** AND first; OR only when AND found nothing and the query has an OR form. */
async function searchText({ orText, ...andSearch }: TextSearch & { orText: string | null }, page: PageRequest): Promise<SearchResult> {
  const and = await findText(andSearch, page);
  if (and.total > 0 || orText === null) return { mode: "and", results: and };
  return { mode: "or", results: await findText({ ...andSearch, text: orText }, page) };
}

/** A law (or decree-law) by its number, a decree by its number and year; none for anything else. */
function citationConditions({ numeroLey, numeroDecreto, anioDecreto }: QueryInterpretation): Condition[] {
  if (numeroLey !== null) return [{ test: "c.tipo_norma IN ('ley', 'decreto_ley') AND c.numero_norma =", value: numeroLey }];
  // The interpreter only gives a decree's year together with its number.
  if (anioDecreto === null) return [];
  return [
    { test: "c.tipo_norma = 'decreto' AND c.numero_norma =", value: numeroDecreto },
    { test: "c.anio_norma =", value: anioDecreto },
  ];
}

/** Each citing ruling once, with its lowest cited article; by importance, then newest first. */
async function listCitingRulings(filter: RulingFilter, { page, pageSize }: PageRequest) {
  const citing = `FROM sentencias s JOIN sentencias_citas c ON c.sentencia_id = s.id WHERE ${filter.clauses.join(" AND ")}`;
  const pageParams = [...filter.params, pageSize, (page - 1) * pageSize];
  const [rows, count] = await Promise.all([
    pool.query(
      // DISTINCT ON needs its ORDER BY to start with s.id, so the real order goes outside.
      `SELECT * FROM (
         SELECT DISTINCT ON (s.id) ${RULING_LIST_COLUMNS}, c.articulo AS articulo_citado ${citing}
         ORDER BY s.id DESC, c.articulo NULLS LAST
       ) t
       ORDER BY CASE t.importancia WHEN 'ALTA' THEN 0 WHEN 'MEDIA' THEN 1 WHEN 'BAJA' THEN 2 ELSE 3 END,
                t.fecha_sentencia DESC NULLS LAST
       LIMIT $${pageParams.length - 1} OFFSET $${pageParams.length}`,
      pageParams,
    ),
    pool.query<{ total: number }>(`SELECT count(DISTINCT s.id)::int AS total ${citing}`, filter.params),
  ]);
  return paginated({ data: rows.rows, total: count.rows[0].total, page, pageSize });
}

async function findText({ tsqueryFunction, text, filter }: TextSearch, { page, pageSize }: PageRequest) {
  const params = [...filter.params, text];
  const tsquery = `${tsqueryFunction}('spanish_unaccent', $${params.length})`;
  const where = [`s.tsv @@ ${tsquery}`, ...filter.clauses].join(" AND ");
  const pageParams = [...params, pageSize, (page - 1) * pageSize];
  const [rows, count] = await Promise.all([
    pool.query(
      `SELECT ${RULING_LIST_COLUMNS},
              ts_rank(s.tsv, ${tsquery}) * ${IMPORTANCE_WEIGHT} AS rank,
              ts_headline('spanish_unaccent', left(coalesce(s.texto, s.resumen, ''), 15000), ${tsquery},
                          'MaxFragments=2, MaxWords=25, MinWords=10') AS fragmento
       FROM sentencias s WHERE ${where}
       ORDER BY rank DESC, s.fecha_sentencia DESC NULLS LAST
       LIMIT $${pageParams.length - 1} OFFSET $${pageParams.length}`,
      pageParams,
    ),
    pool.query<{ total: number }>(`SELECT count(*)::int AS total FROM sentencias s WHERE ${where}`, params),
  ]);
  return paginated({ data: rows.rows, total: count.rows[0].total, page, pageSize });
}
