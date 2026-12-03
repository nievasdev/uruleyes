/**
 * leyes-matching.ts
 * ──────────────────────────────────────────────────────────
 * Criterio de MATCHING de NORMAS (leyes/decretos/constitución) por
 * FTS + semántica, cascada and→or — el equivalente en unidad NORMA de
 * articulos-matching.ts (que trabaja en unidad ARTÍCULO). Lo usa
 * /api/buscar/leyes (server.ts) tanto para la lista de resultados como
 * para el conteo por tipo de las pestañas (badge = tamaño de la lista
 * fusionada de esa pestaña).
 *
 * La unidad de fusión es `leyes.id` (SERIAL PK) — así fusionarRRF
 * (ranking.ts, sobre number[]) queda sin tocar.
 *
 * Deliberadamente NO incluye: RRF, penalización por derogación, boost de
 * feedback, ni paginación/detalle de filas — eso es del handler
 * (server.ts), igual que en articulos-matching.ts.
 * ──────────────────────────────────────────────────────────
 */
import type { Pool } from "pg";
import { QueryInterpretada, type TipoNorma, type FnTsquery } from "./interpretar";
import { toVectorLiteral as vectorALiteral } from "../../comun/embeddings/embedding-model";
import { totalCoincidencias } from "./ranking";
import { filtroNumeroArticulo } from "./matching-articulos";

export interface OpcionesFiltrosLeyes {
  /**
   * Fuerza `l.tipo_norma` a un valor puntual (para contar UN tipo, ignorando
   * el `?tipo=` de la query) — mismo rol que el `tipoOverride` del
   * construirFiltrosBase original de /leyes.
   */
  tipoOverride?: TipoNorma;
  /**
   * Si es false, NO aplica el filtro `tipo` (el `?tipo=` del cliente). Lo usa
   * el conteo por tipo, que arma el mismo filtro de fecha/identificador pero
   * sin restringir por tipo (o lo restringe vía tipoOverride). Default true.
   */
  incluirTipo?: boolean;
}

/**
 * Filtros estructurados (numero_ley/artículo/decreto/constitución/fechas/
 * tipo) sobre la tabla `leyes l`. Precedencia idéntica a /articulos: si la
 * query trae un identificador (numero_ley, numero_decreto o soloConstitucion),
 * ESE manda y el `tipo` explícito se ignora. El filtro de numeroArticulo se
 * expresa como un EXISTS sobre leyes_articulos (propio de la unidad NORMA:
 * "la ley que tenga ese artículo"), no como `a.numero =` (unidad ARTÍCULO).
 */
export function construirFiltrosLeyes(
  interp: QueryInterpretada,
  tipo: TipoNorma | undefined,
  params: unknown[],
  opts?: OpcionesFiltrosLeyes
): string[] {
  const where: string[] = [];
  const incluirTipo = opts?.incluirTipo ?? true;
  if (opts?.tipoOverride) {
    params.push(opts.tipoOverride);
    where.push(`l.tipo_norma = $${params.length}`);
  } else {
    // El identificador de la query (numero_ley/decreto/constitución) gana
    // sobre un `?tipo=` contradictorio del cliente: se ignora en vez de
    // armar un WHERE imposible.
    const tipoImpuestoPorIdentificador =
      interp.numeroLey !== null || interp.numeroDecreto !== null || interp.soloConstitucion;
    if (incluirTipo && tipo && !tipoImpuestoPorIdentificador) {
      params.push(tipo);
      where.push(`l.tipo_norma = $${params.length}`);
    }
  }
  if (interp.numeroLey !== null) {
    params.push(interp.numeroLey);
    // numero_ley no es global para decretos (la numeración reinicia cada
    // año), así que una búsqueda por número de ley nunca debe matchear
    // decretos con ese mismo número.
    where.push(`l.numero_ley = $${params.length} AND l.tipo_norma = 'ley'`);
  }
  if (interp.numeroArticulo !== null) {
    // "ley N artículo M": la ley debe tener ese artículo. Identificador
    // exacto (leyes_articulos.numero es TEXT), nunca fuzzy — más las
    // variantes "N (Anexo)"/"N (Anexo K)" (ver filtroNumeroArticulo en
    // matching-articulos.ts, mismo fragmento SQL que usa la unidad ARTÍCULO,
    // acá dentro de un EXISTS porque la unidad es NORMA: "la ley que tenga
    // ese artículo").
    where.push(
      `EXISTS (SELECT 1 FROM leyes_articulos a WHERE a.fuente_id = l.fuente_id AND ${filtroNumeroArticulo(interp.numeroArticulo, params)})`
    );
  }
  if (interp.numeroDecreto !== null) {
    params.push(interp.numeroDecreto);
    where.push(`l.numero_ley = $${params.length} AND l.tipo_norma = 'decreto'`);
    if (interp.anioDecreto !== null) {
      params.push(interp.anioDecreto);
      where.push(`l.anio_norma = $${params.length}`);
    }
  }
  if (interp.soloConstitucion) {
    where.push(`l.tipo_norma = 'constitucion'`);
  }
  if (interp.fechaDesde) {
    params.push(interp.fechaDesde);
    where.push(`l.fecha_promulgacion >= $${params.length}`);
  }
  if (interp.fechaHasta) {
    params.push(interp.fechaHasta);
    where.push(`l.fecha_promulgacion <= $${params.length}`);
  }
  return where;
}

/** Ids de leyes candidatas por FTS, ordenadas por ts_rank (ventana de ranking, tope `limite`). */
export async function idsLeyesFts(
  pool: Pool,
  texto: string,
  fn: FnTsquery,
  interp: QueryInterpretada,
  tipo: TipoNorma | undefined,
  limite: number,
  opts?: OpcionesFiltrosLeyes
): Promise<number[]> {
  const params: unknown[] = [texto];
  const expr = `${fn}('spanish_unaccent', $1)`;
  const where = [`l.tsv @@ ${expr}`, ...construirFiltrosLeyes(interp, tipo, params, opts)];
  const r = await pool.query<{ id: number }>(
    `SELECT l.id FROM leyes l
     WHERE ${where.join(" AND ")}
     ORDER BY ts_rank(l.tsv, ${expr}) DESC, l.numero_ley DESC
     LIMIT ${limite}`,
    params
  );
  return r.rows.map(f => f.id);
}

/** Conteo EXACTO de leyes que matchean la rama FTS (con los filtros). */
export async function contarLeyesFts(
  pool: Pool,
  texto: string,
  fn: FnTsquery,
  interp: QueryInterpretada,
  tipo: TipoNorma | undefined,
  opts?: OpcionesFiltrosLeyes
): Promise<number> {
  const params: unknown[] = [texto];
  const expr = `${fn}('spanish_unaccent', $1)`;
  const where = [`l.tsv @@ ${expr}`, ...construirFiltrosLeyes(interp, tipo, params, opts)];
  const r = await pool.query<{ total: number }>(
    `SELECT count(*)::int AS total FROM leyes l WHERE ${where.join(" AND ")}`,
    params
  );
  return r.rows[0].total; // count(*) without GROUP BY always returns one row
}

/** Ids de leyes candidatas por similitud coseno de embeddings (>= `umbral`, tope `limite`). */
export async function idsLeyesSemantica(
  pool: Pool,
  vec: number[],
  interp: QueryInterpretada,
  tipo: TipoNorma | undefined,
  umbral: number,
  limite: number,
  opts?: OpcionesFiltrosLeyes
): Promise<number[]> {
  const params: unknown[] = [vectorALiteral(vec)];
  const where = [
    "l.embedding IS NOT NULL",
    `l.embedding <=> $1::vector <= ${1 - umbral}`,
    ...construirFiltrosLeyes(interp, tipo, params, opts),
  ];
  const r = await pool.query<{ id: number }>(
    `SELECT l.id FROM leyes l
     WHERE ${where.join(" AND ")}
     ORDER BY l.embedding <=> $1::vector
     LIMIT ${limite}`,
    params
  );
  return r.rows.map(f => f.id);
}

export interface OpcionesCascadaLeyes {
  usarSemantica: boolean;
  /** Vector YA resuelto por el llamador (o null) — este módulo no decide cacheo. */
  vec: number[] | null;
  candidatosFts: number;
  candidatosSemantica: number;
  umbralSemantica: number;
  /** Filtros extra (tipoOverride/incluirTipo) para el conteo por tipo. */
  filtros?: OpcionesFiltrosLeyes;
}

export interface ResultadoCascadaLeyes {
  modo: "and" | "or";
  textoUsado: string;
  ftsIds: number[];
  semIds: number[];
  /** true si la rama FTS (AND y OR) no matcheó nada por texto — dispara el fallback "sin comillas". */
  ftsVacio: boolean;
}

/**
 * Un nivel de la cascada FTS(and→or) + semántica sobre NORMAS: intenta
 * `textoAnd`; si no matchea nada por FTS y hay `textoOr`, reintenta (modo pasa
 * a 'or'). La rama semántica es independiente de cuál texto ganó. Espejo de
 * cascadaArticulos, en unidad norma.
 */
export async function cascadaLeyes(
  pool: Pool,
  textoAnd: string,
  textoOr: string | null,
  fn: FnTsquery,
  interp: QueryInterpretada,
  tipo: TipoNorma | undefined,
  opts: OpcionesCascadaLeyes
): Promise<ResultadoCascadaLeyes> {
  let modo: "and" | "or" = "and";
  let textoUsado = textoAnd;
  let ftsIds = await idsLeyesFts(pool, textoAnd, fn, interp, tipo, opts.candidatosFts, opts.filtros);
  if (ftsIds.length === 0 && textoOr) {
    ftsIds = await idsLeyesFts(pool, textoOr, fn, interp, tipo, opts.candidatosFts, opts.filtros);
    if (ftsIds.length > 0) {
      modo = "or";
      textoUsado = textoOr;
    }
  }
  const ftsVacio = ftsIds.length === 0;

  const semIds =
    opts.usarSemantica && opts.vec
      ? await idsLeyesSemantica(pool, opts.vec, interp, tipo, opts.umbralSemantica, opts.candidatosSemantica, opts.filtros)
      : [];

  return { modo, textoUsado, ftsIds, semIds, ftsVacio };
}

/**
 * `totalCoincidencias` (ranking.ts) para un resultado de cascadaLeyes:
 * ftsCount exacto (recontado solo si la ventana FTS se truncó al tope) +
 * candidatos puramente semánticos (no presentes en la ventana FTS).
 */
export async function totalCoincidenciasCascadaLeyes(
  pool: Pool,
  resultado: ResultadoCascadaLeyes,
  fn: FnTsquery,
  interp: QueryInterpretada,
  tipo: TipoNorma | undefined,
  candidatosFts: number,
  opts?: OpcionesFiltrosLeyes
): Promise<number> {
  const ftsSet = new Set(resultado.ftsIds);
  const soloSemantica = resultado.semIds.filter(id => !ftsSet.has(id)).length;
  const ftsCount =
    resultado.ftsIds.length < candidatosFts
      ? resultado.ftsIds.length
      : await contarLeyesFts(pool, resultado.textoUsado, fn, interp, tipo, opts);
  return totalCoincidencias(ftsCount, soloSemantica);
}
