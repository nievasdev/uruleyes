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
  titulo: string;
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
    if (esModificatoria(f.titulo)) factor *= opciones.penalizacionModificatoria;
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
  tituloPorId: Map<number, string>,
  queryNormalizada: string
): number[] {
  if (!queryNormalizada) return fusionados;
  const esPromovibleId = new Map<number, boolean>(
    fusionados.map(id => {
      const titulo = tituloPorId.get(id);
      return [id, titulo === undefined ? false : tituloPromovible(titulo, queryNormalizada)];
    })
  );
  const esPromovible = (id: number): boolean => esPromovibleId.get(id) ?? false;
  const frente = fusionados.filter(id => esPromovible(id));
  const resto = fusionados.filter(id => !esPromovible(id));
  return [...frente, ...resto];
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
 * SQL de detalle + headline de un conjunto de ids de `leyes`, en el orden
 * dado (hoy el closure `detallesLeyes` de server.ts). Devuelve { sql,
 * params }, no ejecuta — la cáscara hace el pool.query.
 */
export function sqlDetallesLeyes(args: {
  ids: number[];
  textoTsquery: string | null;
  fn: string | null;
  headlineMaxChars: number;
}): { sql: string; params: unknown[] } {
  const { ids, textoTsquery, fn, headlineMaxChars } = args;
  const params: unknown[] = [ids];
  let columnas = `NULL::float AS rank, left(coalesce(l.texto_completo, l.titulo, ''), 300) AS fragmento`;
  if (textoTsquery && fn) {
    params.push(textoTsquery);
    const expr = `${fn}('spanish_unaccent', $2)`;
    columnas = `ts_rank(l.tsv, ${expr}) AS rank,
                ts_headline('spanish_unaccent', left(coalesce(l.texto_completo, l.titulo, ''), ${headlineMaxChars}), ${expr},
                            'MaxWords=35, MinWords=15, MaxFragments=2, FragmentDelimiter= … ') AS fragmento`;
  }
  const sql = `SELECT l.id, l.fuente_id, l.numero_ley, l.tipo_norma, l.anio_norma, l.titulo, l.resumen,
            l.temas, l.fecha_promulgacion, l.fecha_publicacion, l.acceso, l.vigencia,
            l.derogada_por, ${columnas}
     FROM leyes l
     WHERE l.id = ANY($1::int[])
     ORDER BY array_position($1::int[], l.id)`;
  return { sql, params };
}
