/**
 * buscar-leyes-core.ts
 * ──────────────────────────────────────────────────────────
 * Núcleo puro (sin DB ni Express) de /api/buscar/leyes: ranking (fusión RRF
 * + las dos promociones — título y alias) y armado del SQL de detalle.
 * Extraído de `crearHandlerBuscarLeyes` (server.ts) en la Etapa 3 del
 * refactor (ver PLAN-REFACTOR-BACKEND.md §3/§5/§6) — misma lógica, cero
 * cambios de comportamiento. La cáscara (I/O, pool.query, res.json) vive en
 * buscar-leyes.ts.
 * ──────────────────────────────────────────────────────────
 */

import { fusionarRRF } from "./ranking";
import { tituloPromovible, esModificatoria } from "./titulo-matching";

export interface DatosCandidatoLey {
  id: number;
  /**
   * Nullable de verdad: `leyes.titulo` admite NULL y el corpus real tiene
   * normas sin título. El tipo decía `string` y eso escondía un 500 (un
   * `titulo.toLowerCase()` sobre null) hasta que lo destapó el test de
   * integración del fragmento.
   */
  titulo: string | null;
  vigencia: string | null;
}

export interface OpcionesRankingLeyes {
  rrfK: number;
  pesoSemantica: number;
  penalizacionDerogada: number;
  penalizacionModificatoria: number;
  promoverTituloExacto: boolean;
}

/**
 * Factores de penalización por id: derogada (penalizacionDerogada) ×
 * modificatoria (penalizacionModificatoria, ver titulo-matching.ts) — si un
 * id cae en las dos, se MULTIPLICAN los factores antes de entrar al Map
 * (fusionarRRF no combina, ver JSDoc de OpcionesRRF en ranking.ts).
 */
export function armarPenalizadosLeyes(
  datos: DatosCandidatoLey[],
  opciones: Pick<OpcionesRankingLeyes, "penalizacionDerogada" | "penalizacionModificatoria">
): Map<number, number> {
  const penalizados = new Map<number, number>();
  for (const f of datos) {
    let factor = 1;
    if (f.vigencia === "derogada") factor *= opciones.penalizacionDerogada;
    if (esModificatoria(f.titulo ?? "")) factor *= opciones.penalizacionModificatoria;
    if (factor !== 1) penalizados.set(f.id, factor);
  }
  return penalizados;
}

/**
 * Normaliza la query del usuario para compararla contra el título completo
 * ya limpiado por `tituloPromovible` (titulo-matching.ts): minúsculas, sin
 * tildes, sin puntuación, espacios colapsados. No reusa el
 * prefijo "ley (general) de " porque eso es limpieza de TÍTULO, no de query
 * de usuario (nadie busca "ley de X" esperando que se le saque el prefijo).
 */
export function normalizarQueryParaTitulo(q: string): string {
  return q
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * REGLA 1: promoción por título (tituloPromovible, titulo-matching.ts) —
 * exige que el título COMPLETO (no por segmento, ver el porqué en la
 * cabecera de titulo-matching.ts) sea igual a la query normalizada, y
 * EXCLUYE modificatorias (si no se excluyeran, esta regla promovería
 * exactamente a las modificatorias que la penalización de arriba viene
 * a hundir). Se calcula el booleano UNA sola vez por id (Map) para no
 * llamar dos veces a la función por id al armar los dos buckets. Los
 * dos `filter` sobre `fusionados` PRESERVAN el orden RRF dentro de cada
 * bucket (filter no reordena) — solo reordena candidatos ya presentes
 * en `fusionados`, nunca inserta ids nuevos.
 */
export function aplicarPromocionTitulo(
  fusionados: number[],
  tituloPorId: Map<number, string | null>,
  queryNormalizada: string
): number[] {
  if (!queryNormalizada) return fusionados;
  const promovibles = new Set(filtrarPromoviblesTitulo(fusionados, tituloPorId, queryNormalizada));
  const frente = fusionados.filter(id => promovibles.has(id));
  const resto = fusionados.filter(id => !promovibles.has(id));
  return [...frente, ...resto];
}

/**
 * Los ids cuyo título COMPLETO coincide con la query normalizada — el
 * predicado crudo detrás de la REGLA 1, sin reordenar nada. Se usa en dos
 * lugares con propósitos distintos: `aplicarPromocionTitulo` (ranking: los
 * sube al frente) y el fragmento de `sqlDetallesLeyes` (display: a esas
 * normas les muestra el prefijo de la ley en vez del artículo que matchea).
 * Es UNA sola función a propósito — si los dos usos se separaran, el
 * fragmento podría contradecir al ranking sobre "esta norma es la que el
 * usuario nombró".
 */
export function filtrarPromoviblesTitulo(
  ids: number[],
  tituloPorId: Map<number, string | null>,
  queryNormalizada: string
): number[] {
  if (!queryNormalizada) return [];
  return ids.filter(id => {
    const titulo = tituloPorId.get(id);
    // `== null` cubre las dos ausencias: el id que no está en el Map y la
    // norma cuyo titulo es NULL en la DB.
    return titulo == null ? false : tituloPromovible(titulo, queryNormalizada);
  });
}

/**
 * Alias de fuente_id (los códigos, ver la tabla alias_leyes / migrations.ts): la
 * norma aliaseada va al primer puesto, DESPUÉS de la fusión RRF y ANTES
 * de paginar. Va DESPUÉS de la REGLA 1 a propósito: las dos promociones
 * pueden dispararse en la misma query ("codigo civil" matchea el alias Y
 * coincide con el título completo del Código Civil), y la última en
 * aplicarse es la que manda. Gana el alias porque es una afirmación
 * explícita del usuario sobre QUÉ norma quiere, mientras que la coincidencia
 * de título es una inferencia nuestra. En el caso de arriba las dos
 * coinciden en el resultado; el orden importa cuando no. Un factor multiplicativo no alcanzaría: los scores RRF de
 * los primeros puestos están pegados, igual que pasaba con ts_rank. Y se
 * INSERTA aunque no haya salido de ninguna de las dos ramas (era el caso
 * original: "codigo civil" no traía el Código Civil), porque un alias es
 * una afirmación explícita de qué norma quiere el usuario — si dependiera
 * de que el FTS igual la encuentre, no resolvería nada.
 *
 * `insertado` indica si NO venía de ninguna rama (lo usa totalCoincidencias).
 */
export function aplicarPromocionAlias(
  ordenados: number[],
  idPromovido: number | null
): { ordenados: number[]; insertado: boolean } {
  if (idPromovido === null) return { ordenados, insertado: false };
  const copia = [...ordenados];
  let insertado = false;
  const yaEstaba = copia.indexOf(idPromovido);
  if (yaEstaba >= 0) copia.splice(yaEstaba, 1);
  else insertado = true;
  copia.unshift(idPromovido);
  return { ordenados: copia, insertado };
}

/**
 * Tubería completa de ranking: fusión RRF (ranking.ts) + las dos
 * promociones, en ese orden — título primero, alias después (ver
 * `aplicarPromocionAlias` para el porqué del orden).
 */
export function rankearLeyes(
  entrada: {
    ftsIds: number[];
    semIds: number[];
    datosCandidatos: DatosCandidatoLey[];
    promovidos: Map<number, number>;
    idPromovido: number | null;
    queryNormalizada: string;
  },
  opciones: OpcionesRankingLeyes
): { ordenados: number[]; origen: Map<number, string>; insertado: boolean } {
  const tituloPorId = new Map(entrada.datosCandidatos.map(f => [f.id, f.titulo]));
  const penalizados = armarPenalizadosLeyes(entrada.datosCandidatos, opciones);

  const { ordenados: fusionados, origen } = fusionarRRF(entrada.ftsIds, entrada.semIds, {
    k: opciones.rrfK,
    pesoSemantica: opciones.pesoSemantica,
    penalizados,
    promovidos: entrada.promovidos,
  });

  let ordenados = fusionados;
  if (opciones.promoverTituloExacto) {
    ordenados = aplicarPromocionTitulo(fusionados, tituloPorId, entrada.queryNormalizada);
  }

  const { ordenados: conAlias, insertado } = aplicarPromocionAlias(ordenados, entrada.idPromovido);

  return { ordenados: conAlias, origen, insertado };
}

/**
 * ts_headline re-tokeniza el texto que recibe: sobre el texto_completo
 * entero de leyes grandes (cientos de KB) cuesta ~300-450ms/query y
 * hundía /api/buscar/leyes bajo carga (ver docs/prueba-carga.md). Lo
 * acotamos a un prefijo: ~20× más rápido (≈15-20ms) y el fragmento sigue
 * siendo útil para casi todas las leyes (las grandes pierden el resaltado
 * solo si el término aparece muy profundo; el título pesa A).
 */
export const HEADLINE_MAX_CHARS = 8000;

/**
 * Tope del texto de artículo que entra al ts_headline. El fragmento sale
 * del artículo que matchea (no del prefijo de la ley), pero hay artículos
 * patológicos —anexos enteros tragados como un solo artículo; el peor
 * medido es el art. 5 de la ley 15684, con 718.633 chars— que por sí solos
 * cuestan ~85ms de headline. Con el tope, la mediana de una página de 20
 * baja de 30ms a 15ms y el resaltado sube de 6/20 a 17/20 (medido sobre
 * el corpus real, ver el PR #36).
 */
export const ARTICULO_MAX_CHARS = 8000;

/**
 * Techo de candidatos a artículo que se evalúan contra el filtro de
 * prefijo (`ARTICULO_MAX_CHARS`) antes de degradar al texto de la ley.
 * Tokenizar hasta 8000 chars por candidato con `to_tsvector` es caro, y
 * una ley grande puede tener cientos de artículos que matchean — sin
 * este tope se pagaría ese costo sobre todos ellos. Si ninguno de los
 * `CANDIDATOS_ARTICULO` primeros pasa el filtro, el COALESCE degrada al
 * prefijo de la ley, que es el comportamiento previo al fix.
 */
export const CANDIDATOS_ARTICULO = 10;

/**
 * SQL de detalle + headline de un conjunto de ids de `leyes`, en el orden
 * dado (hoy el closure `detallesLeyes` de server.ts). Devuelve { sql,
 * params }, no ejecuta — la cáscara hace el pool.query.
 */
export function sqlDetallesLeyes(args: {
  ids: number[];
  textoTsquery: string | null;
  fn: string | null;
  headlineMaxChars: number;
  idsPromoviblesTitulo: number[];
  penalizacionDerogada: number;
}): { sql: string; params: unknown[] } {
  const { ids, textoTsquery, fn, headlineMaxChars, idsPromoviblesTitulo, penalizacionDerogada } = args;
  const params: unknown[] = [ids];
  let columnas = `NULL::float AS rank, left(coalesce(l.texto_completo, l.titulo, ''), 300) AS fragmento, NULL::text AS articulo`;
  let lateral = "";
  if (textoTsquery && fn) {
    params.push(textoTsquery);
    const expr = `${fn}('spanish_unaccent', $2)`;
    const opciones = `'MaxWords=35, MinWords=15, MaxFragments=2, FragmentDelimiter= … '`;

    // Cuando el usuario NOMBRÓ la norma (título completo, no un tema), el
    // fragmento debe salir del PREFIJO de la ley, no de un artículo
    // cualquiera que matchee por texto — buscando "codigo civil" no tiene
    // sentido mostrar el art. 187 (medidas provisionales de divorcio) como
    // si fuera lo que define al código. El discriminante es el mismo que el
    // de la REGLA 1 del ranking (`filtrarPromoviblesTitulo`, que compara
    // por igualdad EXACTA del título completo normalizado — nunca
    // `.includes()`; ver titulo-matching.ts para los casos medidos que
    // tumbaron esa variante). El resto de las normas —la mayoría, que
    // coinciden por tema/concepto— sigue mostrando el artículo que matchea.
    params.push(idsPromoviblesTitulo);
    const nParamIds = params.length;

    // El fragmento sale del artículo que matchea; hay tres casos en que el
    // COALESCE degrada al prefijo de la ley (comportamiento histórico):
    // (1) ningún artículo matchea (el término está solo en el
    // título/resumen, o la norma no tiene artículos cargados), (2) los
    // artículos que matchean tienen el match más allá de
    // ARTICULO_MAX_CHARS, así que el fragmento no lo mostraría igual —
    // mejor degradar que devolver un fragmento sin resaltar —, o (3) la
    // norma es una de las nombradas por título (arriba): ahí `l.id <>
    // ALL(...)` va en el WHERE MÁS INTERNO del LATERAL (no en el ON), así
    // que el planner corta el subplan entero con un `One-Time Filter` —
    // nunca llega a tocar `leyes_articulos` ni a tokenizar nada — y `art`
    // sale NULL. Verificado con EXPLAIN (ANALYZE) sobre el Código Civil en
    // producción: con la condición en el ON, Postgres igual ejecuta el
    // ranking de artículos completo (1309 buffers) y recién después lo
    // descarta con `Rows Removed by Join Filter`; con la condición acá
    // adentro y `ON true`, el subplan queda en `never executed` (11
    // buffers). No toca `rank` ni el orden: es solo display.
    columnas = `ts_rank(l.tsv, ${expr}) AS rank,
                COALESCE(
                  ts_headline('spanish_unaccent', left(art.texto, ${ARTICULO_MAX_CHARS}), ${expr}, ${opciones}),
                  ts_headline('spanish_unaccent', left(coalesce(l.texto_completo, l.titulo, ''), ${headlineMaxChars}), ${expr}, ${opciones})
                ) AS fragmento,
                art.numero AS articulo`;
    lateral = `LEFT JOIN LATERAL (
                 SELECT c.numero, c.texto
                 FROM (
                   SELECT a.numero, a.texto, a.ordinal,
                          ts_rank(a.tsv, ${expr})
                          * CASE WHEN a.derogado_por IS NOT NULL THEN ${penalizacionDerogada} ELSE 1 END AS rank_art
                   FROM leyes_articulos a
                   WHERE a.fuente_id = l.fuente_id AND a.tsv @@ ${expr}
                     AND l.id <> ALL($${nParamIds}::int[])
                   ORDER BY rank_art DESC, a.ordinal
                   LIMIT ${CANDIDATOS_ARTICULO}
                 ) c
                 WHERE to_tsvector('spanish_unaccent', left(c.texto, ${ARTICULO_MAX_CHARS})) @@ ${expr}
                 ORDER BY c.rank_art DESC, c.ordinal
                 LIMIT 1
               ) art ON true`;
  }
  const sql = `SELECT l.id, l.fuente_id, l.numero_ley, l.tipo_norma, l.anio_norma, l.titulo, l.resumen,
            l.temas, l.fecha_promulgacion, l.fecha_publicacion, l.acceso, l.vigencia,
            l.derogada_por, ${columnas}
     FROM leyes l
     ${lateral}
     WHERE l.id = ANY($1::int[])
     ORDER BY array_position($1::int[], l.id)`;
  return { sql, params };
}
