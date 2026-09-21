/**
 * buscar-leyes.ts
 * ──────────────────────────────────────────────────────────
 * Cáscara de /api/buscar/leyes: lee params, ejecuta pool.query, delega el
 * ranking al núcleo puro (buscar-leyes-core.ts) y arma la respuesta. Cero
 * lógica de ranking propia. Extraído de `crearHandlerBuscarLeyes`
 * (server.ts) en la Etapa 3 del refactor (ver PLAN-REFACTOR-BACKEND.md
 * §3/§5/§6) — misma lógica, cero cambios de comportamiento.
 * ──────────────────────────────────────────────────────────
 */

import express from "express";
import { pool } from "../../comun/db";
import {
  interpretarQuery,
  normalizarParaFeedback,
  tieneIdentificador,
  QueryInterpretada,
  type TipoNorma,
  type FnTsquery,
} from "./interpretar";
import { buscarDestacado } from "../../comun/destacados-db";
import { embeberConsulta } from "../../comun/embeddings/pool";
import { PENALIZACION_DEROGADA } from "./ranking";
import { cascadaArticulos, construirFiltrosArticulos, totalCoincidenciasCascada } from "./matching-articulos";
import {
  cascadaLeyes,
  construirFiltrosLeyes,
  totalCoincidenciasCascadaLeyes,
  type ResultadoCascadaLeyes,
} from "./matching-leyes";
import {
  parsePaginacion,
  registrarBusqueda,
  parseQ,
  parseTipo,
  buscarFactoresAprobados,
  floatEnv,
  intEnv,
  CANDIDATOS_FTS,
  CANDIDATOS_SEMANTICA,
  RRF_K,
  UMBRAL_SIM_SEMANTICA,
  corregirTypos,
  haySemantica,
  planificarTsquery,
  metaBusqueda,
} from "../server-comun";
import {
  rankearLeyes,
  normalizarQueryParaTitulo,
  filtrarPromoviblesTitulo,
  sqlDetallesLeyes,
  HEADLINE_MAX_CHARS,
  type DatosCandidatoLey,
} from "./leyes-core";

/**
 * Las tres constantes de arriba están calibradas para la unidad ARTÍCULO
 * (texto corto y específico). `/api/buscar/leyes` rankea NORMAS, cuyo
 * embedding se arma de "Ley N: título\nresumen" — una query coloquial
 * corta contra el resumen de una ley entera da similitudes bastante más
 * bajas, así que el piso de 0.85 heredado de artículos deja la rama
 * semántica de leyes en CERO candidatos (medido el 2026-07-31 con
 * scripts/eval-ranking.ts sobre un snapshot de prod: "alquiler inquilino
 * paga" devolvía 150 resultados, todos origen 'fts'). De ahí que la unidad
 * NORMA tenga sus propias perillas — el default tiene que ser el valor
 * correcto para ESTA unidad, no el heredado de artículos.
 *
 * PESO_RAMA_SEMANTICA_LEYES default es 0.25 (no hereda el 0.5 de artículos):
 * `leyes.embedding` solo cubre ~7,5% del corpus (3.203 de 42.458 normas —
 * el backfill de resúmenes sigue en curso), contra el 100% de los artículos,
 * así que la rama semántica de leyes solo puede proponer normas de esa
 * fracción embebida. Medido el 2026-08-05 sobre las 50 queries reales más
 * frecuentes: con 0.5 la ley 14219 (Arrendamientos Urbanos) queda FUERA del
 * top-5 de "arrendamiento", desplazada por leyes modernas periféricas que sí
 * están embebidas; con 0.25 vuelve a aparecer. Subir este valor a medida que
 * el backfill de resúmenes avance y la cobertura de `leyes.embedding` crezca.
 */
const UMBRAL_SIM_SEMANTICA_LEYES = floatEnv("BUSCAR_UMBRAL_SIM_SEMANTICA_LEYES", UMBRAL_SIM_SEMANTICA);
const PESO_RAMA_SEMANTICA_LEYES = floatEnv("BUSCAR_PESO_RAMA_SEMANTICA_LEYES", 0.25);
const CANDIDATOS_SEMANTICA_LEYES = intEnv("BUSCAR_CANDIDATOS_SEMANTICA_LEYES", CANDIDATOS_SEMANTICA);
/**
 * Factor que multiplica el score de una ley MODIFICATORIA (título que
 * arranca con "modificacion(es)/sustitucion/prorroga/interpretacion", ver
 * titulo-matching.ts) en /api/buscar/leyes: apagada por default (1.0, no-op)
 * porque penalizar por título es más arriesgado que promover (falsos
 * positivos posibles) y todavía no está medido en prod — perilla lista para
 * prender si REGLA 1 (promoción, ver abajo) no alcanza sola.
 */
const PENALIZACION_MODIFICATORIA_LEYES = floatEnv("BUSCAR_PENALIZACION_MODIFICATORIA", 1.0);
/**
 * REGLA 1: si un candidato ya presente en `ordenados` tiene el título
 * COMPLETO IGUAL, letra por letra, a la query normalizada (ver
 * `tituloPromovible`, titulo-matching.ts), se lo sube al frente — reordena,
 * nunca inserta ids nuevos. Prendida por default (1): es la norma central
 * de un tema quedando enterrada bajo sus modificatorias (ver
 * titulo-matching.ts para los casos reales que motivaron esto, y para por
 * qué la coincidencia se exige contra el título COMPLETO y no por segmento).
 */
const PROMOVER_TITULO_EXACTO_LEYES = intEnv("BUSCAR_PROMOVER_TITULO_EXACTO", 1);

/**
 * Búsqueda full-text sobre leyes (título con peso A + texto completo).
 * Si q es un número, también machea numero_ley exacto (ej. q=19889).
 * Sintaxis de q estilo buscador web (websearch_to_tsquery): comillas
 * para frases, OR, -término para excluir.
 * Si la búsqueda AND no machea nada (consultas largas en lenguaje
 * natural), reintenta con los términos en OR y ts_rank ordena por
 * cuántos machearon; la respuesta lo señala con modo='or'.
 * Cascada adicional para frases entre comillas ("frase exacta"): si tras
 * AND (y el OR de arriba, que no aplica a una sola frase) sigue en 0,
 * se reinterpreta la query SIN las comillas (sinónimos y typos vuelven a
 * jugar) y se repite la cascada AND→OR con ese plan nuevo — modo='sin_comillas'
 * y frase_exacta=false, aunque la nueva búsqueda también termine en 0 (la
 * búsqueda efectiva pasó a ser sin comillas). frase_exacta=true únicamente
 * cuando los resultados devueltos provienen de la vía websearch con comillas.
 */
/**
 * Factoría del handler de /api/buscar/leyes: `registrarLog` decide si el
 * pedido se loguea en busquedas_log. La lógica es EXACTAMENTE la misma para
 * el canal público (`registrarLog=true`, /api/buscar/leyes) y el canal
 * interno (`registrarLog=false`, /api/admin/buscar/leyes) — se evita
 * duplicar toda la cascada and→or(→sin_comillas) y los conteos por tipo;
 * lo único condicionado es la llamada a registrarBusqueda al final.
 */
/**
 * Norma destacada de la consulta, con la MISMA forma que un hit de `data`
 * (más `nota`/`via`), para que el frontend la renderice con el componente de
 * tarjeta que ya tiene. Null si no hay destacado, si la norma se borró, o si
 * no corresponde a la pestaña abierta.
 *
 * `fragmento` viaja null a propósito: el fragmento resaltado sale del match
 * de la query, y el destacado existe justamente para los casos en que la
 * query NO matchea bien esa norma — un ts_headline forzado devolvería el
 * arranque del texto sin nada resaltado, que se lee como un bug. La tarjeta
 * muestra el resumen, igual que cualquier hit sin resaltado.
 *
 * El filtro por `tipo` es lo que evita la incoherencia de destacar una ley
 * en la pestaña Decretos: si el usuario acotó a un tipo, un destacado de
 * otro tipo simplemente no se muestra.
 */
async function traerDestacado(
  qNormalizada: string,
  usarSemantica: boolean,
  obtenerVec: () => Promise<number[]>,
  tipo?: TipoNorma
): Promise<Record<string, unknown> | null> {
  const elegido = await buscarDestacado(qNormalizada, usarSemantica, obtenerVec);
  if (!elegido) return null;
  try {
    const params: unknown[] = [elegido.fuenteId];
    let filtroTipo = "";
    if (tipo) {
      params.push(tipo);
      filtroTipo = ` AND l.tipo_norma = $${params.length}`;
    }
    const r = await pool.query(
      `SELECT l.id, l.fuente_id, l.numero_ley, l.tipo_norma, l.anio_norma, l.titulo, l.resumen,
              l.temas, l.fecha_promulgacion, l.fecha_publicacion, l.acceso, l.vigencia,
              l.derogada_por, NULL::float AS rank, NULL::text AS fragmento, NULL::text AS articulo
       FROM leyes l
       WHERE l.fuente_id = $1${filtroTipo}`,
      params
    );
    if (r.rows.length === 0) return null;
    return { ...r.rows[0], nota: elegido.nota, via: elegido.via };
  } catch (e) {
    console.warn(`⚠ Destacado omitido al traer la norma: ${(e as Error).message}`);
    return null;
  }
}

export function crearHandlerBuscarLeyes(registrarLog: boolean) {
  return async (req: express.Request, res: express.Response) => {
  const q = parseQ(req, res);
  if (q === null) return;
  const tipo = parseTipo(req, res);
  if (tipo === false) return;
  const { page, pageSize } = parsePaginacion(req.query);
  const offset = (page - 1) * pageSize;
  let interp = await interpretarQuery(q, corregirTypos);
  let plan = planificarTsquery(interp);

  // Boost por feedback aprobado: se calcula UNA sola vez, con la q ORIGINAL
  // del usuario (la que efectivamente se votó) y la interpretación inicial —
  // no se recalcula si la cascada "sin comillas" más abajo reinterpreta la
  // query, a propósito (ver docs/decisiones-busqueda.md). Vacío en modo
  // 'filtros' (sin texto conceptual, nada que boostear).
  const usarSemanticaLeyes = await haySemantica();
  let vecConsultaLeyes: number[] | null = null;
  async function obtenerVecConsultaLeyes(): Promise<number[]> {
    if (!vecConsultaLeyes) vecConsultaLeyes = await embeberConsulta(interp.textoConceptual);
    return vecConsultaLeyes;
  }
  /**
   * Vector de la CLAVE NORMALIZADA de la consulta, memoizado APARTE del de la
   * búsqueda (que embebe `interp.textoConceptual`). Lo comparten el boost de
   * feedback y la norma destacada, y la diferencia no es cosmética: los dos
   * guardan su `q_embedding` sobre `normalizarParaFeedback(q)`, así que
   * comparar contra el texto conceptual mide dos representaciones distintas
   * y la similitud se degrada (ver el JSDoc medido de
   * buscarFactoresAprobados en server-comun.ts).
   *
   * Con la comparación cruzada la feature parecía andar en los tests —donde
   * el mock de embeddings devuelve un vector fijo para cualquier texto— y
   * disparaba de menos en real.
   *
   * VA ANTES de la primera llamada a buscarFactoresAprobados: `let vecClave`
   * está en zona muerta temporal hasta que se ejecuta su línea, y el
   * ReferenceError caería DENTRO del try/catch de esa función, degradando a
   * "sin boost" en silencio.
   */
  let vecClave: number[] | null = null;
  async function obtenerVecClave(): Promise<number[]> {
    // `q` ya pasó la guardia de parseQ, pero TS no propaga ese estrechamiento
    // dentro de la closure — el ?? "" es inerte (mismo caso que tamanoListaTipo).
    if (!vecClave) vecClave = await embeberConsulta(normalizarParaFeedback(q ?? ""));
    return vecClave;
  }

  const factoresPorFuente = plan.texto
    ? await buscarFactoresAprobados(q, usarSemanticaLeyes, obtenerVecClave)
    : new Map<string, number>();

  /**
   * Detalle + headline de un conjunto de ids de `leyes`, en el orden dado.
   * `idsPromovibles` son las normas que el usuario nombró por título
   * completo: a esas el fragmento les sale del prefijo de la ley y no del
   * artículo que matchea (ver sqlDetallesLeyes). El llamador los pasa ya
   * calculados a partir de `datosCandidatos`, que ya trae el título de
   * todos los candidatos para la REGLA 1 del ranking — así el fragmento no
   * cuesta un roundtrip nuevo a la DB por búsqueda. La excepción es el id
   * que INSERTA la promoción por alias (no es candidato): su título se
   * trae aparte, y solo en ese caso.
   */
  async function detallesLeyes(ids: number[], textoTsquery: string | null, idsPromovibles: number[]) {
    if (ids.length === 0) return [];
    const { sql, params } = sqlDetallesLeyes({
      ids,
      textoTsquery,
      fn: plan.fn,
      headlineMaxChars: HEADLINE_MAX_CHARS,
      idsPromoviblesTitulo: idsPromovibles,
      penalizacionDerogada: PENALIZACION_DEROGADA,
    });
    const r = await pool.query(sql, params);
    return r.rows;
  }

  /**
   * Trae id+titulo+vigencia de TODOS los candidatos en una sola query (no
   * solo los derogados): antes esta función solo traía derogados, pero
   * REGLA 1/2 (promoción y penalización por título) también necesitan el
   * título de cada candidato, y separarlo en una query aparte sería un
   * roundtrip nuevo a la DB por cada búsqueda de /api/buscar/leyes. Se
   * fusiona acá adentro para que siga siendo UNA sola query; el llamador
   * deriva de estos datos tanto el Set de derogados como el de
   * modificatorias (vía esModificatoria sobre el título).
   */
  async function datosCandidatosLeyes(ids: number[]): Promise<DatosCandidatoLey[]> {
    if (ids.length === 0) return [];
    const r = await pool.query<DatosCandidatoLey>(
      `SELECT l.id, l.titulo, l.vigencia FROM leyes l WHERE l.id = ANY($1::int[])`,
      [ids]
    );
    return r.rows;
  }

  /**
   * Boost por feedback de relevancia, traducido de fuente_id a `leyes.id` —
   * mismo criterio que `buscarPromovidos` de /api/buscar/articulos, pero acá
   * `factoresPorFuente` ya está calculado una sola vez arriba (con la q
   * ORIGINAL), así que solo hace falta el mapeo a ids candidatos.
   */
  async function promovidosLeyes(candidatos: number[]): Promise<Map<number, number>> {
    const promovidos = new Map<number, number>();
    if (candidatos.length === 0 || factoresPorFuente.size === 0) return promovidos;
    try {
      const r = await pool.query<{ id: number; fuente_id: string }>(
        `SELECT id, fuente_id FROM leyes WHERE id = ANY($1::int[])`,
        [candidatos]
      );
      for (const fila of r.rows) {
        const factor = factoresPorFuente.get(fila.fuente_id);
        if (factor !== undefined) promovidos.set(fila.id, factor);
      }
    } catch (e) {
      console.warn(`⚠ Boost de feedback omitido (mapeo a leyes): ${(e as Error).message}`);
    }
    return promovidos;
  }

  /**
   * `leyes.id` de la norma promovida por un alias de fuente_id (los códigos),
   * o null si no hay alias o si la norma NO pasa los filtros activos.
   *
   * Lo segundo importa: la promoción INSERTA la norma en la lista aunque no
   * la haya traído ninguna rama, así que sin este chequeo un `?tipo=decreto`
   * o un rango de fechas podrían devolver una norma que los viola. Con un
   * numero_ley explícito en la query directamente no se promueve: el usuario
   * pidió un identificador exacto y eso manda sobre cualquier apodo.
   */
  async function idPromovidoLeyes(): Promise<number | null> {
    if (!interp.fuenteIdPromovido) return null;
    if (interp.numeroLey !== null) return null;
    const cond = ["fuente_id = $1"];
    const params: unknown[] = [interp.fuenteIdPromovido];
    if (tipo) {
      params.push(tipo);
      cond.push(`tipo_norma = $${params.length}`);
    }
    if (interp.fechaDesde) {
      params.push(interp.fechaDesde);
      cond.push(`fecha_promulgacion >= $${params.length}`);
    }
    if (interp.fechaHasta) {
      params.push(interp.fechaHasta);
      cond.push(`fecha_promulgacion <= $${params.length}`);
    }
    try {
      const r = await pool.query<{ id: number }>(
        `SELECT id FROM leyes WHERE ${cond.join(" AND ")}`,
        params
      );
      return r.rows[0]?.id ?? null;
    } catch (e) {
      console.warn(`⚠ Promoción por alias omitida: ${(e as Error).message}`);
      return null;
    }
  }

  /**
   * Cascada FTS(and→or)+semántica sobre NORMAS (leyes-matching.ts) + fusión
   * RRF + paginación, para el plan/interp ACTUALES (lee `plan`/`interp`/
   * `tipo` del scope externo, igual que `computarResultados` de
   * /api/buscar/articulos, para que la re-interpretación "sin comillas" de
   * abajo la reuse sin duplicar la función).
   *
   * El ranking (fusión RRF + promoción por título + promoción por alias) se
   * delega al núcleo puro `rankearLeyes` (buscar-leyes-core.ts) — acá solo
   * se junta la data (candidatos, penalización, boost, alias) y se pagina.
   */
  async function computarLeyes(): Promise<{
    modo: "and" | "or";
    textoUsado: string;
    total: number;
    totalCoincidencias: number;
    filas: unknown[];
    ftsVacio: boolean;
  }> {
    const textoInicial = plan.texto as string;
    const rc = await cascadaLeyes(pool, textoInicial, plan.textoOr, plan.fn as FnTsquery, interp, tipo as TipoNorma | undefined, {
      usarSemantica: usarSemanticaLeyes,
      vec: usarSemanticaLeyes ? await obtenerVecConsultaLeyes() : null,
      candidatosFts: CANDIDATOS_FTS,
      candidatosSemantica: CANDIDATOS_SEMANTICA_LEYES,
      umbralSemantica: UMBRAL_SIM_SEMANTICA_LEYES,
    });
    const { modo, textoUsado, ftsIds, semIds, ftsVacio } = rc;

    const candidatos = [...new Set([...ftsIds, ...semIds])];
    const datosCandidatos = await datosCandidatosLeyes(candidatos);
    const promovidos = await promovidosLeyes(candidatos);
    const idPromovido = await idPromovidoLeyes();
    const queryNormalizada = normalizarQueryParaTitulo(q ?? "");

    const { ordenados, origen, insertado } = rankearLeyes(
      { ftsIds, semIds, datosCandidatos, promovidos, idPromovido, queryNormalizada },
      {
        rrfK: RRF_K,
        pesoSemantica: PESO_RAMA_SEMANTICA_LEYES,
        penalizacionDerogada: PENALIZACION_DEROGADA,
        penalizacionModificatoria: PENALIZACION_MODIFICATORIA_LEYES,
        promoverTituloExacto: PROMOVER_TITULO_EXACTO_LEYES === 1,
      }
    );

    const total = ordenados.length;
    const totalCoinc = await totalCoincidenciasCascadaLeyes(
      pool,
      rc,
      plan.fn as FnTsquery,
      interp,
      tipo as TipoNorma | undefined,
      CANDIDATOS_FTS
    );

    const pagina = ordenados.slice(offset, offset + pageSize);
    // La promoción por alias puede INSERTAR un id que no vino de ninguna
    // rama, así que no está en `datosCandidatos`: sin su título,
    // filtrarPromoviblesTitulo no lo reconoce como "nombrado por título" y
    // el fragmento sale de un artículo profundo (el art. 187 del Código
    // Civil). Se completan solo los faltantes: la query extra se paga
    // únicamente cuando hubo inserción, no en cada búsqueda.
    const tituloPorId = new Map(datosCandidatos.map(f => [f.id, f.titulo]));
    const faltantes = pagina.filter(id => !tituloPorId.has(id));
    for (const f of await datosCandidatosLeyes(faltantes)) tituloPorId.set(f.id, f.titulo);
    const promovibles = filtrarPromoviblesTitulo(pagina, tituloPorId, queryNormalizada);
    const filas = (await detallesLeyes(pagina, textoUsado, promovibles)).map(f => ({
      ...(f as { id: number }),
      origen: origen.get((f as { id: number }).id) ?? "fts",
    }));

    return {
      modo,
      textoUsado,
      total,
      // La promovida que no venía de ninguna rama suma una coincidencia real
      // que el conteo de la cascada no vio (no matcheó el tsquery).
      totalCoincidencias: totalCoinc + (insertado ? 1 : 0),
      filas,
      ftsVacio,
    };
  }

  // "Frase exacta" solo cuando la sintaxis explícita vino de comillas: un
  // -término u OR sueltos no activan la cascada sin comillas de abajo (el
  // usuario ya está siendo explícito sobre exclusión/alternativas, distinto
  // problema al de una frase que no aparece tal cual).
  const fraseExacta = interp.usarWebsearch && interp.textoConceptual.includes('"');

  // Snapshot de la interpretación/plan ORIGINALES, ANTES de que la cascada
  // global de abajo los mute (reinterpretación "sin comillas"): el reconteo
  // acotado por tipo (recontarTipoEscopado, más abajo) tiene que arrancar
  // siempre desde acá, no desde el resultado de la cascada global.
  const interpOriginal = interp;
  const planOriginal = plan;
  const fraseExactaOriginal = fraseExacta;

  // Vector de la rama semántica para el conteo por tipo: memoizado aparte
  // del de la búsqueda principal, con el textoConceptual ORIGINAL (mismo
  // criterio que contarArticulosConstitucion más abajo).
  let vecContMemo: number[] | null = null;
  async function vecCont(): Promise<number[]> {
    if (!vecContMemo) vecContMemo = await embeberConsulta(interpOriginal.textoConceptual);
    return vecContMemo;
  }

  /**
   * Tamaño de la lista fusionada (|ftsIds ∪ semIds|) para UN tipo_norma —
   * el badge de la pestaña Leyes/Decretos es el tamaño de esa lista, no un
   * count(*) estructural: tiene que coincidir con lo que traería esa pestaña
   * si el usuario la abriera con `?tipo=T`. Corre la MISMA cascada
   * and→or(→sin_comillas) que `computarLeyes()`, pero ACOTADA a ese tipo y
   * arrancando siempre desde la interpretación ORIGINAL de la query
   * (interpOriginal/planOriginal/fraseExactaOriginal), no desde la que ganó
   * a nivel de corpus completo — mismo criterio que contarArticulosConstitucion.
   */
  async function tamanoListaTipo(t: TipoNorma): Promise<number> {
    const vec = usarSemanticaLeyes ? await vecCont() : null;
    const corrida = async (
      textoAnd: string,
      textoOr: string | null,
      fn: FnTsquery,
      interpArg: QueryInterpretada
    ): Promise<ResultadoCascadaLeyes> =>
      cascadaLeyes(pool, textoAnd, textoOr, fn, interpArg, undefined, {
        usarSemantica: usarSemanticaLeyes,
        vec,
        candidatosFts: CANDIDATOS_FTS,
        candidatosSemantica: CANDIDATOS_SEMANTICA_LEYES,
        umbralSemantica: UMBRAL_SIM_SEMANTICA_LEYES,
        filtros: { tipoOverride: t, incluirTipo: false },
      });
    const union = (rc: ResultadoCascadaLeyes) => new Set([...rc.ftsIds, ...rc.semIds]).size;

    // Nivel and→or (cascadaLeyes ya hace el and→or interno).
    const rc = await corrida(planOriginal.texto as string, planOriginal.textoOr, planOriginal.fn as FnTsquery, interpOriginal);

    // Profundizar a "sin comillas" depende SOLO de ftsVacio (+ que la query
    // original traiga una frase entre comillas), igual que computarLeyes: que
    // la rama semántica haya traído candidatos NO es motivo para no
    // reinterpretar, porque la pestaña (?tipo=T) sí los reinterpreta y
    // terminaría mostrando más resultados que los que anuncia este badge.
    if (rc.ftsVacio && fraseExactaOriginal) {
      // `q` ya pasó la guardia de null en el handler (parseQ), pero TS no
      // propaga ese estrechamiento dentro de esta closure — el ?? "" es inerte.
      const interpSC = await interpretarQuery((q ?? "").replace(/"/g, " "), corregirTypos);
      const planSC = planificarTsquery(interpSC);
      if (planSC.texto && planSC.fn) {
        const rcSC = await corrida(planSC.texto, planSC.textoOr, planSC.fn as FnTsquery, interpSC);
        return union(rcSC);
      }
      // Sin comillas no quedó texto (frase de puras stopwords): computarLeyes
      // revierte y conserva el resultado de la vía CON comillas, así que acá
      // se devuelve el de `rc`, no 0.
    }
    return union(rc);
  }

  /**
   * Conteo de resultados por tipo_norma (badges de las pestañas Leyes/
   * Decretos; el de Constitución se calcula aparte, en unidad ARTÍCULOS —
   * ver contarArticulosConstitucion más abajo). Sin texto conceptual (modo
   * 'filtros'), es un count(*) estructural exacto (GROUP BY); con texto,
   * cada tipo es el tamaño de su propia lista fusionada FTS+semántica
   * (tamanoListaTipo).
   */
  async function contarPorTipo(): Promise<{ ley: number; decreto: number; constitucion: number }> {
    const conteos = { ley: 0, decreto: 0, constitucion: 0 };
    if (!planOriginal.texto) {
      const params: unknown[] = [];
      const where = construirFiltrosLeyes(interpOriginal, undefined, params, { incluirTipo: false });
      const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
      const r = await pool.query<{ tipo_norma: TipoNorma; total: number }>(
        `SELECT l.tipo_norma, count(*)::int AS total FROM leyes l ${whereSql} GROUP BY l.tipo_norma`,
        params
      );
      for (const f of r.rows) conteos[f.tipo_norma] = f.total;
      return conteos;
    }
    conteos.ley = await tamanoListaTipo("ley");
    conteos.decreto = await tamanoListaTipo("decreto");
    return conteos;
  }

  /**
   * conteos.constitucion en unidad ARTÍCULOS: a diferencia de ley/decreto
   * (que listan NORMAS en su pestaña), la pestaña Constitución del
   * frontend lista ARTÍCULOS (Buscador.tsx: /api/buscar/articulos?tipo=
   * constitucion — una "norma" con 1 resultado sería inútil para buscar
   * dentro de ella). Usa el MISMO criterio de matching que ese endpoint —
   * `cascadaArticulos`/`totalCoincidenciasCascada`/`construirFiltrosArticulos`
   * de articulos-matching.ts, COMPARTIDO (no una copia local): la precedencia
   * del identificador sobre `?tipo=`, los umbrales/topes de FTS y semántica,
   * y la cascada and→or(→sin_comillas) son exactamente los mismos que usaría
   * /api/buscar/articulos?tipo=constitucion con esta query.
   *
   * Arranca siempre de interpOriginal/planOriginal/fraseExactaOriginal (la
   * interpretación ANTES de que la cascada global de /leyes los mute) para
   * replicar lo que /articulos calcularía desde cero, no lo que /leyes ya
   * resolvió a nivel de corpus completo.
   */
  async function contarArticulosConstitucion(): Promise<number> {
    // Camino sin texto conceptual: solo filtros estructurados, total exacto
    // — igual que la rama "sin texto conceptual" de /api/buscar/articulos.
    if (!planOriginal.texto) {
      const params: unknown[] = [];
      const where = construirFiltrosArticulos(interpOriginal, "constitucion", params);
      const r = await pool.query<{ total: number }>(
        `SELECT count(*)::int AS total FROM leyes_articulos a
         JOIN leyes l ON l.fuente_id = a.fuente_id
         WHERE ${where.join(" AND ")}`,
        params
      );
      return r.rows[0]?.total ?? 0;
    }

    // Vector de la rama semántica: memoizado UNA sola vez (con el
    // textoConceptual ORIGINAL, antes de cualquier reinterpretación) y
    // reusado en todos los niveles de la cascada de abajo — replica a
    // propósito el mismo cache "incorrecto" de obtenerVecConsulta en
    // /api/buscar/articulos (ver comentario ahí): el objetivo es que este
    // conteo coincida con lo que esa pestaña devuelve HOY, quirk incluido,
    // no con una versión "corregida" que luego divergiría del endpoint real.
    let vecMemo: number[] | null = null;
    async function obtenerVec(): Promise<number[]> {
      if (!vecMemo) vecMemo = await embeberConsulta(interpOriginal.textoConceptual);
      return vecMemo;
    }

    async function nivel(
      textoAnd: string,
      textoOr: string | null,
      fn: FnTsquery,
      interpArg: QueryInterpretada
    ): Promise<{ ftsVacio: boolean; total: number }> {
      const resultadoCascada = await cascadaArticulos(pool, textoAnd, textoOr, fn, interpArg, "constitucion", {
        usarSemantica: usarSemanticaLeyes,
        vec: usarSemanticaLeyes ? await obtenerVec() : null,
        candidatosFts: CANDIDATOS_FTS,
        candidatosSemantica: CANDIDATOS_SEMANTICA,
        umbralSemantica: UMBRAL_SIM_SEMANTICA,
      });
      const total = await totalCoincidenciasCascada(
        pool,
        resultadoCascada,
        fn,
        interpArg,
        "constitucion",
        CANDIDATOS_FTS
      );
      return { ftsVacio: resultadoCascada.ftsVacio, total };
    }

    let resultado = await nivel(planOriginal.texto, planOriginal.textoOr, planOriginal.fn as FnTsquery, interpOriginal);

    // Fallback "sin comillas", mismo disparador que /api/buscar/articulos:
    // ftsVacio (no total===0 — con semántica activa puede haber candidatos
    // puramente semánticos con la frase entre comillas).
    if (fraseExactaOriginal && resultado.ftsVacio) {
      const interpSinComillas = await interpretarQuery((q ?? "").replace(/"/g, " "), corregirTypos);
      const planSinComillas = planificarTsquery(interpSinComillas);
      if (planSinComillas.texto && planSinComillas.fn) {
        resultado = await nivel(
          planSinComillas.texto,
          planSinComillas.textoOr,
          planSinComillas.fn as FnTsquery,
          interpSinComillas
        );
      }
      // Sin comillas no quedó texto (puras stopwords): se mantiene el
      // resultado de la vía con comillas, mismo criterio que el resto del
      // handler.
    }

    return resultado.total;
  }

  let modo: "and" | "or" | "filtros" | "sin_comillas";
  let resultado: { filas: unknown[]; total: number; totalCoincidencias: number };

  if (!plan.texto) {
    // ── Camino sin texto conceptual: solo filtros estructurados ──
    const params: unknown[] = [];
    const where = construirFiltrosLeyes(interp, tipo as TipoNorma | undefined, params);
    if (where.length === 0) {
      res.status(400).json({ error: "No se pudo interpretar la búsqueda (sin términos ni filtros)" });
      return;
    }
    modo = "filtros";
    const whereSql = where.join(" AND ");
    const [filasRes, totalRes] = await Promise.all([
      pool.query(
        `SELECT l.fuente_id, l.numero_ley, l.tipo_norma, l.anio_norma, l.titulo, l.resumen,
                l.temas, l.fecha_promulgacion, l.fecha_publicacion, l.acceso, l.vigencia,
                l.derogada_por, NULL::float AS rank, left(coalesce(l.texto_completo, l.titulo, ''), 300) AS fragmento,
                NULL::text AS articulo
         FROM leyes l WHERE ${whereSql} ORDER BY l.numero_ley DESC
         LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, pageSize, offset]
      ),
      pool.query(`SELECT count(*)::int AS total FROM leyes l WHERE ${whereSql}`, params),
    ]);
    const total = totalRes.rows[0].total as number;
    resultado = { filas: filasRes.rows, total, totalCoincidencias: total };
  } else {
    // ── Camino con texto: cascada híbrida (FTS+semántica, RRF) + fallback
    // "sin comillas" (mismo criterio que /api/buscar/articulos) ──
    let r = await computarLeyes();
    modo = r.modo;
    if (fraseExacta && r.ftsVacio) {
      const interpComillas = interp;
      const planComillas = plan;
      interp = await interpretarQuery(q.replace(/"/g, " "), corregirTypos);
      plan = planificarTsquery(interp);
      if (plan.texto) {
        modo = "sin_comillas";
        r = await computarLeyes();
      } else {
        // Sin comillas no quedó texto ni filtros (frase de puras
        // stopwords): revertimos interp/plan, mismo criterio que
        // /api/buscar/articulos — `modo` conserva el de la vía con comillas.
        interp = interpComillas;
        plan = planComillas;
      }
    }
    resultado = { filas: r.filas, total: r.total, totalCoincidencias: r.totalCoincidencias };
  }

  // conteos.ley/decreto (FTS+semántica en unidad NORMA, ver contarPorTipo) y
  // conteos.constitucion (FTS+semántica en unidad ARTÍCULOS, ver
  // contarArticulosConstitucion) se calculan sobre tablas independientes
  // (`leyes` vs `leyes_articulos`) y no dependen uno del otro — se lanzan en
  // paralelo. No se saltea el cálculo cuando `?tipo=` viene seteado (ej. la
  // pestaña Leyes pide tipo=ley): el frontend (Buscador.tsx,
  // aplicarResultado) usa el `conteos` de CUALQUIER respuesta de
  // /api/buscar/leyes para las 3 pestañas, tipo-scoped o no.
  const [conteos, conteoConstitucion] = await Promise.all([contarPorTipo(), contarArticulosConstitucion()]);
  conteos.constitucion = conteoConstitucion;

  // Norma destacada (curada a mano desde el panel): la única palanca que fija
  // la posición 1 en vez de mover un score. Se busca con la q ORIGINAL y la
  // interpretación inicial, mismo criterio que el boost de feedback.
  //
  // Dos guardas, y la segunda no es opcional: `tieneIdentificador` replica el
  // corte que ya hace buscarSugerencia. Sin ella, "ley 19889 recibo de sueldo"
  // normaliza a la MISMA clave que "recibo de sueldo" (el pre-parser saca el
  // número) y quien pidió una norma por su número recibiría destacada otra
  // distinta — el peor error posible de esta palanca. Lo destapó el test.
  const destacado = planOriginal.texto && !tieneIdentificador(q)
    ? await traerDestacado(
        normalizarParaFeedback(q),
        usarSemanticaLeyes,
        obtenerVecClave,
        tipo
      )
    : null;

  // Se saca de la lista para no mostrarlo dos veces: el frontend lo pinta
  // aparte, arriba. `total`/`conteos` NO se ajustan a propósito — siguen
  // contando lo que hay en el corpus, que es lo que el badge de la pestaña
  // promete; descontar 1 haría que la pestaña anuncie menos de lo que trae.
  const filas = destacado
    ? (resultado.filas as { fuente_id?: string }[]).filter(f => f.fuente_id !== destacado.fuente_id)
    : resultado.filas;

  // Nunca reportamos frase_exacta=true si los resultados vinieron de la vía
  // "sin comillas" — mismo criterio que /api/buscar/articulos.
  const fraseExactaFinal = modo === "sin_comillas" ? false : fraseExacta;

  res.json({
    ...(await metaBusqueda(q, interp, modo, fraseExactaFinal, tipo)),
    conteos,
    semantica: usarSemanticaLeyes,
    destacado,
    data: filas,
    page,
    pageSize,
    total: resultado.total,
    totalCoincidencias: resultado.totalCoincidencias,
    totalPages: Math.max(1, Math.ceil(resultado.total / pageSize)),
  });
  if (registrarLog) registrarBusqueda(req, "leyes", q, modo, resultado.totalCoincidencias);
  };
}
