/**
 * articulos-matching.ts
 * ──────────────────────────────────────────────────────────
 * Criterio de MATCHING de artículos (FTS + semántica, cascada and→or),
 * COMPARTIDO entre /api/buscar/articulos (server.ts) y el conteo de la
 * pestaña Constitución de /api/buscar/leyes (esa pestaña lista ARTÍCULOS,
 * no normas — ver Buscador.tsx del frontend, fetchPage: sc==='constitucion'
 * llama /api/buscar/articulos?tipo=constitucion).
 *
 * Por qué existe este módulo: antes de esta extracción, el conteo de
 * /api/buscar/leyes tenía su propia copia a mano de este criterio
 * (filtros/idsFts/contarFts/idsSemantica/la cascada and→or) — y esa copia
 * YA nació desincronizada (no replicaba la precedencia del identificador
 * de la query sobre `?tipo=`, ver `construirFiltrosArticulos` abajo).
 * Copiar el criterio es exactamente el mecanismo que produjo el bug
 * original (dos endpoints que se desincronizan): un solo lugar con el
 * criterio de matching evita que vuelva a pasar. Ambos endpoints deben
 * importar de acá — ninguno debe mantener su propia copia.
 *
 * Deliberadamente NO incluye: RRF, boost de feedback, ni paginación/detalle
 * de filas — eso es exclusivo de /api/buscar/articulos (su propio
 * ranking/presentación). El conteo de /leyes solo necesita saber CUÁNTOS
 * artículos matchean.
 *
 * SÍ incluye una penalización liviana por derogación en el ORDER BY de la
 * ventana FTS (`idsArticulosFts`, más abajo): si no se pondera acá, los
 * artículos con `derogado_por` copan la ventana (tope `CANDIDATOS_FTS`,
 * hoy 200) y desplazan a los vigentes ANTES de que la penalización real de
 * /api/buscar/articulos (post-fusión RRF, ver PENALIZACION_DEROGADA en
 * server.ts) pueda opinar — caso real: Ley Orgánica Militar (435/436
 * artículos derogados) copaba 105/200 candidatos para la query "militar".
 * Los derogados NUNCA se excluyen acá, solo se ordenan más abajo, así que
 * siguen apareciendo cuando casi no hay vigentes.
 * ──────────────────────────────────────────────────────────
 */
import type { Pool } from "pg";
import { QueryInterpretada, type TipoNorma, type FnTsquery } from "./busqueda";
import { vectorALiteral } from "./embeddings-core";
import { totalCoincidencias } from "./ranking";

/**
 * Fragmento SQL para matchear `leyes_articulos.numero` contra un número de
 * artículo pedido por el usuario ("artículo 11"), aceptando también las
 * variantes de anexo que produce `numerarArticulosDeAnexo` (normalizar-core.ts):
 * cuando un artículo viene de un ANEXO y convive con artículos propios de la
 * norma, su `numero` no queda "11" sino "11 (Anexo)" (un solo anexo) o
 * "11 (Anexo 2)" (varios anexos). Sin este OR, una cita tan directa como
 * "artículo 11 del decreto 200/022" da CERO resultados apenas ese artículo 11
 * es del Reglamento anexo — justo el contenido que le interesa a quien busca.
 * El comodín va DESPUÉS de `' (Anexo'` (nunca pegado al número) para que
 * "artículo 1" no matchee "11" ni "11 (Anexo)". Empuja `numero` una sola vez
 * a `params` y referencia el mismo `$N` dos veces (Postgres lo permite) —
 * seguro contra comodines de LIKE porque el único llamador pasa
 * `interp.numeroArticulo`, que interpretarQuery únicamente puebla con
 * dígitos o romanos validados (nunca texto libre, ver `extraerNumeroArticulo`
 * en busqueda.ts).
 */
export function filtroNumeroArticulo(numero: string, params: unknown[]): string {
  params.push(numero);
  const n = params.length;
  return `(a.numero = $${n} OR a.numero LIKE $${n} || ' (Anexo%')`;
}

/**
 * Filtros estructurados (numero_ley/artículo/decreto/constitución/fechas/
 * tipo) para el JOIN `leyes_articulos a ↔ leyes l`. Precedencia: si la
 * query trae un identificador (numero_ley, numero_decreto, soloConstitucion
 * o el apodo pelado de un código — soloAlias), ESE manda y el `tipo`
 * explícito se IGNORA — un `?tipo=constitucion` con q="ley 19889" no arma
 * un WHERE imposible; en cambio, devuelve los artículos de la ley 19889
 * (el identificador gana). Mismo criterio, exactamente, que espera un
 * usuario que tipea un número de ley estando parado en cualquier pestaña.
 */
export function construirFiltrosArticulos(
  interp: QueryInterpretada,
  tipo: TipoNorma | undefined,
  params: unknown[]
): string[] {
  const where: string[] = [];
  const tipoImpuestoPorIdentificador =
    interp.numeroLey !== null ||
    interp.numeroDecreto !== null ||
    interp.soloConstitucion ||
    (interp.soloAlias && interp.fuenteIdPromovido !== null);
  if (tipo && !tipoImpuestoPorIdentificador) {
    params.push(tipo);
    where.push(`l.tipo_norma = $${params.length}`);
  }
  if (interp.soloAlias && interp.fuenteIdPromovido !== null) {
    // Apodo pelado de un código ("cgp", "codigo civil"): filtra por su
    // fuente_id directo, igual que numeroLey/numeroDecreto imponen el suyo.
    params.push(interp.fuenteIdPromovido);
    where.push(`l.fuente_id = $${params.length}`);
  }
  if (interp.numeroLey !== null) {
    params.push(interp.numeroLey);
    // numero_ley no es global para decretos (la numeración reinicia cada
    // año), así que una búsqueda por número de ley nunca debe matchear
    // decretos con ese mismo número.
    where.push(`l.numero_ley = $${params.length} AND l.tipo_norma = 'ley'`);
  }
  if (interp.numeroArticulo !== null) {
    // Identificador exacto sobre leyes_articulos.numero (TEXT: "1", "26",
    // "2 bis"...), nunca fuzzy — más las variantes "N (Anexo)"/"N (Anexo K)"
    // (ver filtroNumeroArticulo arriba). Combina con numero_ley si ambos
    // están presentes ("ley 19889 articulo 5").
    where.push(filtroNumeroArticulo(interp.numeroArticulo, params));
  }
  if (interp.numeroDecreto !== null) {
    params.push(interp.numeroDecreto);
    // Igual criterio que numero_ley/solo_constitucion: el identificador de
    // decreto impone el tipo incondicionalmente.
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

// Misma magnitud que PENALIZACION_DEROGADA (server.ts, ~línea 506): no se
// importa de acá porque server.ts importa de este módulo (crearía un ciclo)
// — si esa constante cambia, actualizar también acá.
const PENALIZACION_DEROGADO_VENTANA = 0.5;

/**
 * Ids de artículos candidatos por FTS, ordenados por ts_rank (ventana de
 * ranking, tope `limite`) — con los artículos con `derogado_por` marcado
 * ponderados a la mitad, para que no copen la ventana (ver comentario del
 * encabezado del módulo). No excluye a los derogados, solo los hunde en
 * el orden.
 */
export async function idsArticulosFts(
  pool: Pool,
  texto: string,
  fn: FnTsquery,
  interp: QueryInterpretada,
  tipo: TipoNorma | undefined,
  limite: number
): Promise<number[]> {
  const params: unknown[] = [texto];
  const expr = `${fn}('spanish_unaccent', $1)`;
  const where = [`a.tsv @@ ${expr}`, ...construirFiltrosArticulos(interp, tipo, params)];
  const r = await pool.query<{ id: number }>(
    `SELECT a.id FROM leyes_articulos a
     JOIN leyes l ON l.fuente_id = a.fuente_id
     WHERE ${where.join(" AND ")}
     ORDER BY ts_rank(a.tsv, ${expr}) * CASE WHEN a.derogado_por IS NOT NULL THEN ${PENALIZACION_DEROGADO_VENTANA} ELSE 1 END DESC,
              l.numero_ley DESC, a.ordinal
     LIMIT ${limite}`,
    params
  );
  return r.rows.map(f => f.id);
}

/** Conteo EXACTO de artículos que matchean la rama FTS (con los filtros). */
export async function contarArticulosFts(
  pool: Pool,
  texto: string,
  fn: FnTsquery,
  interp: QueryInterpretada,
  tipo: TipoNorma | undefined
): Promise<number> {
  const params: unknown[] = [texto];
  const expr = `${fn}('spanish_unaccent', $1)`;
  const where = [`a.tsv @@ ${expr}`, ...construirFiltrosArticulos(interp, tipo, params)];
  const r = await pool.query<{ total: number }>(
    `SELECT count(*)::int AS total FROM leyes_articulos a
     JOIN leyes l ON l.fuente_id = a.fuente_id
     WHERE ${where.join(" AND ")}`,
    params
  );
  return r.rows[0]?.total ?? 0;
}

/** Ids de artículos candidatos por similitud coseno de embeddings (>= `umbral`, tope `limite`). */
export async function idsArticulosSemantica(
  pool: Pool,
  vec: number[],
  interp: QueryInterpretada,
  tipo: TipoNorma | undefined,
  umbral: number,
  limite: number
): Promise<number[]> {
  const params: unknown[] = [vectorALiteral(vec)];
  const where = [
    "a.embedding IS NOT NULL",
    `a.embedding <=> $1::vector <= ${1 - umbral}`,
    ...construirFiltrosArticulos(interp, tipo, params),
  ];
  const r = await pool.query<{ id: number }>(
    `SELECT a.id FROM leyes_articulos a
     JOIN leyes l ON l.fuente_id = a.fuente_id
     WHERE ${where.join(" AND ")}
     ORDER BY a.embedding <=> $1::vector
     LIMIT ${limite}`,
    params
  );
  return r.rows.map(f => f.id);
}

export interface OpcionesCascadaArticulos {
  usarSemantica: boolean;
  /**
   * Vector YA resuelto por el llamador (o null si no aplica) — este módulo
   * no decide cacheo/memoización del embedding, eso queda a criterio del
   * llamador (ver nota sobre el cache de /api/buscar/articulos en
   * server.ts, obtenerVecConsulta: cachea el vector de la interpretación
   * CON comillas y no lo recalcula tras la reinterpretación "sin comillas"
   * — un comportamiento discutible mantenido a propósito, no corregido acá
   * para no alterar lo que la pestaña de artículos devuelve hoy).
   */
  vec: number[] | null;
  candidatosFts: number;
  candidatosSemantica: number;
  umbralSemantica: number;
}

export interface ResultadoCascadaArticulos {
  modo: "and" | "or";
  textoUsado: string;
  ftsIds: number[];
  semIds: number[];
  /** true si la rama FTS (AND y OR) no matcheó nada por texto — dispara el fallback "sin comillas" en el llamador. */
  ftsVacio: boolean;
}

/**
 * Un nivel de la cascada FTS(and→or) + semántica: intenta `textoAnd`; si no
 * matchea nada por FTS y hay `textoOr`, reintenta con ese (modo pasa a
 * 'or'). La rama semántica es independiente de cuál texto ganó (corre
 * siempre que `usarSemantica` y haya vector). Este es el criterio real de
 * computarResultados() de /api/buscar/articulos, ahora compartido — ambos
 * endpoints llaman a ESTA función, ninguno mantiene su propia copia.
 */
export async function cascadaArticulos(
  pool: Pool,
  textoAnd: string,
  textoOr: string | null,
  fn: FnTsquery,
  interp: QueryInterpretada,
  tipo: TipoNorma | undefined,
  opts: OpcionesCascadaArticulos
): Promise<ResultadoCascadaArticulos> {
  let modo: "and" | "or" = "and";
  let textoUsado = textoAnd;
  let ftsIds = await idsArticulosFts(pool, textoAnd, fn, interp, tipo, opts.candidatosFts);
  if (ftsIds.length === 0 && textoOr) {
    ftsIds = await idsArticulosFts(pool, textoOr, fn, interp, tipo, opts.candidatosFts);
    if (ftsIds.length > 0) {
      modo = "or";
      textoUsado = textoOr;
    }
  }
  const ftsVacio = ftsIds.length === 0;

  const semIds =
    opts.usarSemantica && opts.vec
      ? await idsArticulosSemantica(pool, opts.vec, interp, tipo, opts.umbralSemantica, opts.candidatosSemantica)
      : [];

  return { modo, textoUsado, ftsIds, semIds, ftsVacio };
}

/**
 * `totalCoincidencias` (ranking.ts) para un resultado de cascadaArticulos:
 * ftsCount exacto (recontado solo si la ventana FTS se truncó al tope) +
 * candidatos puramente semánticos (no presentes en la ventana FTS). Mismo
 * cálculo que /api/buscar/articulos reporta en su campo `totalCoincidencias`.
 */
export async function totalCoincidenciasCascada(
  pool: Pool,
  resultado: ResultadoCascadaArticulos,
  fn: FnTsquery,
  interp: QueryInterpretada,
  tipo: TipoNorma | undefined,
  candidatosFts: number
): Promise<number> {
  const ftsSet = new Set(resultado.ftsIds);
  const soloSemantica = resultado.semIds.filter(id => !ftsSet.has(id)).length;
  const ftsCount =
    resultado.ftsIds.length < candidatosFts
      ? resultado.ftsIds.length
      : await contarArticulosFts(pool, resultado.textoUsado, fn, interp, tipo);
  return totalCoincidencias(ftsCount, soloSemantica);
}
