/**
 * buscar-articulos-core.ts
 * ──────────────────────────────────────────────────────────
 * Núcleo puro (sin DB ni Express) de /api/buscar/articulos: armado de
 * penalizaciones, mapeo de promovidos (feedback + alias) y el SQL de
 * detalle. Extraído de `crearHandlerBuscarArticulos` (server.ts) en la
 * Etapa 4 del refactor (ver PLAN-REFACTOR-BACKEND.md §3/§5/§6) — misma
 * lógica, cero cambios de comportamiento. La cáscara (I/O, pool.query,
 * res.json) vive en buscar-articulos.ts. La fusión RRF en sí sigue en
 * ranking.ts (compartida con /api/buscar/leyes); acá solo se arman los
 * dos Map que se le pasan.
 * ──────────────────────────────────────────────────────────
 */

/**
 * Penalizados por id: artículos cuya norma está derogada o que tienen
 * derogación TOTAL declarada por IMPO (ver idsPenalizables en la cáscara,
 * que arma el Set con la query a la DB) — un mismo factor
 * `penalizacionDerogada` para ambos casos, sin acumular si un id cae en
 * las dos condiciones a la vez (ya viene deduplicado en el Set).
 */
export function armarPenalizadosArticulos(
  idsPenalizables: Set<number>,
  penalizacionDerogada: number
): Map<number, number> {
  return new Map([...idsPenalizables].map(id => [id, penalizacionDerogada]));
}

/**
 * Traduce filas `{id, fuente_id}` (ya acotadas a los ids candidatos de esta
 * búsqueda) a un Map<articulo_id, factor>, combinando dos fuentes de boost:
 *  - `factoresPorFuente`: feedback de relevancia aprobado (fuente_id → factor).
 *  - alias de fuente_id (los códigos, ver BOOST_ALIAS_FUENTE en la cáscara):
 *    si la fila pertenece a la norma promovida por alias, su factor es el
 *    MÁXIMO entre el de feedback (si lo hay) y `boostAliasFuente` — nunca la
 *    suma, y nunca por debajo de `boostAliasFuente` aunque no haya feedback.
 * Mismo criterio que `promovidosLeyes`/`buscarPromovidos` de server.ts antes
 * de la extracción: un artículo sin ninguna de las dos señales queda afuera
 * del Map (equivale a factor 1, no-op en fusionarRRF).
 */
export function mapearPromovidosArticulos(
  filas: { id: number; fuente_id: string }[],
  factoresPorFuente: Map<string, number>,
  fuenteIdPromovido: string | null | undefined,
  boostAliasFuente: number
): Map<number, number> {
  const promovidos = new Map<number, number>();
  for (const fila of filas) {
    let factor = factoresPorFuente.get(fila.fuente_id);
    if (fuenteIdPromovido && fila.fuente_id === fuenteIdPromovido) {
      factor = Math.max(factor ?? 1, boostAliasFuente);
    }
    if (factor !== undefined) promovidos.set(fila.id, factor);
  }
  return promovidos;
}

/**
 * SQL de detalle + headline de un conjunto de ids de `leyes_articulos`, en
 * el orden dado (hoy el closure `detalles` de server.ts). Devuelve
 * { sql, params }, no ejecuta — la cáscara hace el pool.query.
 */
export function sqlDetallesArticulos(args: {
  ids: number[];
  textoTsquery: string | null;
  fn: string | null;
}): { sql: string; params: unknown[] } {
  const { ids, textoTsquery, fn } = args;
  const params: unknown[] = [ids];
  let columnas = `NULL::float AS rank, left(a.texto, 300) AS fragmento`;
  if (textoTsquery && fn) {
    params.push(textoTsquery);
    const expr = `${fn}('spanish_unaccent', $2)`;
    columnas = `ts_rank(a.tsv, ${expr}) AS rank,
                ts_headline('spanish_unaccent', a.texto, ${expr},
                            'MaxWords=35, MinWords=15, MaxFragments=2, FragmentDelimiter= … ') AS fragmento`;
  }
  const sql = `SELECT a.id, a.fuente_id, a.ordinal, a.numero, a.texto, a.notas, a.origen_texto, a.derogado_por,
          l.numero_ley, l.tipo_norma, l.anio_norma, l.titulo, l.fecha_promulgacion,
          l.vigencia, l.derogada_por, ${columnas}
   FROM leyes_articulos a
   JOIN leyes l ON l.fuente_id = a.fuente_id
   WHERE a.id = ANY($1::int[])
   ORDER BY array_position($1::int[], a.id)`;
  return { sql, params };
}
