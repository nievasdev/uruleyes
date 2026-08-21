/**
 * buscar-articulos.ts
 * ──────────────────────────────────────────────────────────
 * Cáscara de /api/buscar/articulos: lee params, ejecuta pool.query, delega
 * el armado de penalizados/promovidos y el SQL de detalle al núcleo puro
 * (buscar-articulos-core.ts) y arma la respuesta. Extraído de
 * `crearHandlerBuscarArticulos` (server.ts) en la Etapa 4 del refactor (ver
 * PLAN-REFACTOR-BACKEND.md §3/§5/§6) — misma lógica, cero cambios de
 * comportamiento.
 * ──────────────────────────────────────────────────────────
 */

import express from "express";
import { pool } from "../../comun/db";
import { interpretarQuery, normalizarParaFeedback, type TipoNorma, type FnTsquery } from "./interpretar";
import { embeberConsulta } from "../../comun/embeddings/pool";
import { fusionarRRF, PENALIZACION_DEROGADA } from "./ranking";
import { cascadaArticulos, construirFiltrosArticulos, totalCoincidenciasCascada } from "./matching-articulos";
import {
  floatEnv,
  parsePaginacion,
  registrarBusqueda,
  parseQ,
  parseTipo,
  buscarFactoresAprobados,
  CANDIDATOS_FTS,
  CANDIDATOS_SEMANTICA,
  RRF_K,
  UMBRAL_SIM_SEMANTICA,
  corregirTypos,
  haySemantica,
  planificarTsquery,
  metaBusqueda,
} from "../server-comun";
import { armarPenalizadosArticulos, mapearPromovidosArticulos, sqlDetallesArticulos } from "./articulos-core";

/**
 * Peso de la rama semántica en el RRF (la FTS pesa 1). Con 0.5, un hit
 * solo-semántico rankea como un hit FTS de posición ~2x: la semántica
 * complementa a la búsqueda por palabras, no compite de igual a igual
 * — reduce el ruido de candidatos cercanos-en-coseno pero irrelevantes
 * (presupuestos, rendiciones de cuentas con vocabulario laboral).
 */
const PESO_RAMA_SEMANTICA = floatEnv("BUSCAR_PESO_RAMA_SEMANTICA", 0.5);

/**
 * Boost (no promoción) para artículos de una norma con alias de fuente_id
 * (los códigos, ver la tabla alias_leyes / migrations.ts) en /api/buscar/articulos.
 * A diferencia de /api/buscar/leyes, acá NO se fuerza el primer puesto: una
 * norma con miles de artículos (el Código Civil tiene 2334) pondría todos
 * por encima de cualquier otro resultado si se promoviera igual. Factor alto
 * pero acotado, por encima del techo del boost de feedback (factorBoost(),
 * que satura en 1,5) para que gane en caso de empate con feedback normal.
 */
const BOOST_ALIAS_FUENTE = 3;

/**
 * Búsqueda híbrida sobre artículos (la unidad de resultado del buscador):
 * cada hit trae el artículo + la metadata de su ley y un fragmento
 * resaltado con <b>…</b>.
 *
 * Paginación: la rama FTS aporta una ventana de hasta CANDIDATOS_FTS
 * artículos ordenados por ts_rank (la espina dorsal navegable), y la rama
 * semántica un complemento acotado; se fusionan con RRF (ranking.ts) y se
 * pagina con slice sobre la lista fusionada — toda página es alcanzable.
 * La respuesta trae `total` (resultados navegables) y `totalCoincidencias`
 * (conteo honesto; mayor que `total` cuando la ventana FTS se truncó, para
 * que la UI muestre "N coincidencias · mostrando las M más relevantes").
 *
 * Cascada "sin comillas" (mismo criterio que /api/buscar/leyes): si la
 * query trae una frase entre comillas y la rama FTS (AND y OR) no matcheó
 * nada por texto (`ftsVacio`, no `total === 0` — con semántica activa el
 * total fusionado puede ser > 0 por candidatos puramente semánticos aunque
 * la frase literal no aparezca en ningún resultado), se reinterpreta la
 * query sin las comillas (sinónimos y typos vuelven a jugar) y se repite la
 * cascada completa con ese plan nuevo — `modo` pasa a `'sin_comillas'` y
 * `frase_exacta` a `false`, aunque el reintento también termine en 0.
 * `frase_exacta` tampoco es `true` cuando la rama FTS quedó vacía y lo
 * mostrado son puros candidatos semánticos, aun sin pasar por la cascada.
 */
/**
 * Factoría del handler de /api/buscar/articulos — mismo motivo que
 * crearHandlerBuscarLeyes: `registrarLog` es la ÚNICA diferencia entre el
 * canal público y el interno (/api/admin/buscar/articulos), condicionando
 * las dos llamadas a registrarBusqueda (camino "solo filtros" y camino con
 * cascada FTS+semántica) sin duplicar la lógica de búsqueda.
 */
export function crearHandlerBuscarArticulos(registrarLog: boolean) {
  return async (req: express.Request, res: express.Response) => {
  const q = parseQ(req, res);
  if (q === null) return;
  const tipo = parseTipo(req, res);
  if (tipo === false) return;
  const { page, pageSize } = parsePaginacion(req.query);
  const offset = (page - 1) * pageSize;

  let interp = await interpretarQuery(q, corregirTypos);
  let plan = planificarTsquery(interp);
  if (interp.soloAlias) {
    // Apodo pelado de un código ("cgp", "codigo civil"): el texto conceptual
    // que quedó son las palabras del alias mismo (ver aplicarAliasLeyes en
    // busqueda.ts) — si entrara al FTS, filtraría los artículos del código
    // que casualmente las contienen (ej. los que dicen "codigo"/"civil") en
    // vez de listar el código entero. El filtro l.fuente_id que
    // construirFiltrosArticulos agrega para soloAlias ya alcanza, así que
    // se descarta el texto y se cae al camino "solo filtros" de abajo —
    // mismo camino que ya usa "luc" (alias numérico) hoy.
    plan = { fn: null, texto: null, textoOr: null };
  }
  // Ver comentario equivalente en /api/buscar/leyes: solo comillas activan
  // la cascada sin comillas de abajo.
  const fraseExacta = interp.usarWebsearch && interp.textoConceptual.includes('"');

  // Filtros estructurados compartidos por todas las ramas — criterio
  // COMPARTIDO con el conteo de la pestaña Constitución de /api/buscar/leyes
  // (articulos-matching.ts): ningún endpoint mantiene su propia copia, para
  // que no puedan desincronizarse (ver comentario del módulo).
  function filtros(params: unknown[]): string[] {
    // `tipo` ya pasó la guardia `=== false` en el handler (parseQ/parseTipo),
    // pero TS no propaga ese estrechamiento dentro de una función anidada
    // (hoisted) — el cast es inerte en runtime.
    return construirFiltrosArticulos(interp, tipo as TipoNorma | undefined, params);
  }

  /** Detalle + headline de un conjunto de ids, en el orden dado. */
  async function detalles(ids: number[], textoTsquery: string | null) {
    if (ids.length === 0) return [];
    const { sql, params } = sqlDetallesArticulos({ ids, textoTsquery, fn: plan.fn });
    const filasRes = await pool.query(sql, params);
    return filasRes.rows;
  }

  // ── Camino sin texto conceptual: solo filtros estructurados ──
  if (!plan.texto) {
    const params: unknown[] = [];
    const where = filtros(params);
    if (where.length === 0) {
      res.status(400).json({ error: "No se pudo interpretar la búsqueda (sin términos ni filtros)" });
      return;
    }
    const whereSql = where.join(" AND ");
    const [filasRes, totalRes] = await Promise.all([
      pool.query(
        `SELECT a.id, a.fuente_id, a.ordinal, a.numero, a.texto, a.notas, a.origen_texto, a.derogado_por,
                l.numero_ley, l.tipo_norma, l.anio_norma, l.titulo, l.fecha_promulgacion,
                l.vigencia, l.derogada_por,
                NULL::float AS rank, left(a.texto, 300) AS fragmento
         FROM leyes_articulos a
         JOIN leyes l ON l.fuente_id = a.fuente_id
         WHERE ${whereSql}
         ORDER BY l.numero_ley DESC, a.ordinal
         LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, pageSize, offset]
      ),
      pool.query(
        `SELECT count(*)::int AS total
         FROM leyes_articulos a JOIN leyes l ON l.fuente_id = a.fuente_id
         WHERE ${whereSql}`,
        params
      ),
    ]);
    const total = totalRes.rows[0].total as number;
    res.json({
      ...(await metaBusqueda(q, interp, "filtros", false, tipo, interp.soloAlias)),
      semantica: false,
      data: filasRes.rows,
      page,
      pageSize,
      total,
      totalCoincidencias: total, // solo filtros: paginación SQL real, total exacto
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
    });
    if (registrarLog) registrarBusqueda(req, "articulos", q, "filtros", total);
    return;
  }

  // ── Camino con texto: FTS (+ semántica si está operativa), fusión RRF ──
  // La cascada FTS(and→or)+semántica y el conteo `totalCoincidencias` viven
  // en articulos-matching.ts (cascadaArticulos/totalCoincidenciasCascada),
  // COMPARTIDOS con el conteo de la pestaña Constitución de
  // /api/buscar/leyes — ver comentario del módulo.

  // Embedding de la query: se computa una sola vez y se reusa tanto para la
  // rama semántica (pasado como `vec` a cascadaArticulos) como para el boost
  // de feedback (buscarPromovidos), que solo lo necesita si no hubo match
  // exacto de q_normalizada.
  //
  // OJO — cache incorrecto tras el fallback "sin comillas" (incidencia
  // conocida, NO corregida acá a propósito: cambiar esto altera lo que
  // /api/buscar/articulos devuelve hoy, fuera del alcance de este fix):
  // `vecConsulta` se memoiza en la PRIMERA llamada (con la interpretación
  // CON comillas) y nunca se recalcula, aunque `interp.textoConceptual` haya
  // cambiado tras la reinterpretación "sin comillas" — la rama semántica del
  // reintento sigue usando el vector de la frase entre comillas, no el de la
  // query reinterpretada. El conteo de /api/buscar/leyes (contarArticulosTipo,
  // más abajo) replica ESTE mismo comportamiento (no lo "corrige" tampoco),
  // precisamente para que el contador coincida con lo que esta pestaña
  // devuelve hoy, quirk incluido.
  let vecConsulta: number[] | null = null;
  async function obtenerVecConsulta(): Promise<number[]> {
    if (!vecConsulta) vecConsulta = await embeberConsulta(interp.textoConceptual);
    return vecConsulta;
  }

  /**
   * Vector de la CLAVE NORMALIZADA, memoizado aparte del de la búsqueda: lo
   * usa el boost de feedback, cuyo q_embedding se guarda sobre la clave (ver
   * buscarFactoresAprobados en server-comun.ts). Se calcula con la `q`
   * ORIGINAL, la misma con la que se buscan las propuestas aprobadas.
   *
   * Va declarado ANTES de la primera llamada a buscarFactoresAprobados: si
   * quedara después, el `let` estaría en zona muerta temporal y el
   * ReferenceError caería dentro del try/catch de esa función, degradando a
   * "sin boost" en silencio.
   */
  let vecClave: number[] | null = null;
  async function obtenerVecClave(): Promise<number[]> {
    // `q` es la query original del request (la misma que buscarPromovidos le
    // pasa a buscarFactoresAprobados); ya pasó la guardia de parseQ, pero TS
    // no propaga ese estrechamiento dentro de la closure.
    if (!vecClave) vecClave = await embeberConsulta(normalizarParaFeedback(q ?? ""));
    return vecClave;
  }

  const usarSemantica = await haySemantica();

  /**
   * Ids de candidatos penalizables en la fusión: pertenecen a una norma
   * derogada (`leyes.vigencia = 'derogada'`) O el propio artículo tiene
   * derogación TOTAL declarada por IMPO (`leyes_articulos.derogado_por IS
   * NOT NULL` — ver normalizar-core.ts/extraerDerogacion; NUNCA marca
   * derogaciones parciales de un inciso). Una sola query sobre la unión de
   * ambas ramas, ≤ CANDIDATOS_FTS + CANDIDATOS_SEMANTICA ids. Devuelve un
   * `Set<number>`, así que un artículo derogado DENTRO de una norma
   * derogada se penaliza UNA SOLA VEZ (no se acumulan las dos condiciones)
   * — mismo factor `PENALIZACION_DEROGADA` en ambos casos.
   */
  async function idsPenalizables(ids: number[]): Promise<Set<number>> {
    if (ids.length === 0) return new Set();
    const r = await pool.query<{ id: number }>(
      `SELECT a.id FROM leyes_articulos a
       JOIN leyes l ON l.fuente_id = a.fuente_id
       WHERE a.id = ANY($1::int[])
         AND (l.vigencia = 'derogada' OR a.derogado_por IS NOT NULL)`,
      [ids]
    );
    return new Set(r.rows.map(f => f.id));
  }

  /**
   * Boost por feedback de relevancia (norma → artículos candidatos): obtiene
   * el mapa fuente_id → factor de propuestas APROBADAS (buscarFactoresAprobados
   * arriba) y lo traduce a un Map<articulo_id, factor> — SOLO sobre los ids ya
   * candidatos de esta búsqueda (ftsIds ∪ semIds), nunca sobre todos los
   * artículos de la norma completa. Todo artículo candidato de una norma
   * promovida recibe el mismo factor. Nunca se llama en modo 'filtros' (ya
   * retornó antes). Cualquier error se atrapa y degrada a "sin boost".
   */
  async function buscarPromovidos(qOriginal: string, candidatosIds: number[]): Promise<Map<number, number>> {
    const promovidos = new Map<number, number>();
    if (candidatosIds.length === 0) return promovidos;
    const factoresPorFuente = await buscarFactoresAprobados(qOriginal, usarSemantica, obtenerVecClave);
    // Alias de fuente_id (los códigos): mismo mecanismo de mapeo id→fuente_id
    // que el boost de feedback, pero acá el factor es fijo (BOOST_ALIAS_FUENTE)
    // en vez de venir de votos — así que una sola query cubre ambos casos.
    if (factoresPorFuente.size === 0 && !interp.fuenteIdPromovido) return promovidos;
    try {
      const r = await pool.query<{ id: number; fuente_id: string }>(
        `SELECT id, fuente_id FROM leyes_articulos WHERE id = ANY($1)`,
        [candidatosIds]
      );
      return mapearPromovidosArticulos(r.rows, factoresPorFuente, interp.fuenteIdPromovido, BOOST_ALIAS_FUENTE);
    } catch (e) {
      console.warn(`⚠ Boost de feedback/alias omitido (mapeo a artículos): ${(e as Error).message}`);
    }
    return promovidos;
  }

  /**
   * Corre la cascada FTS(AND→OR) + semántica + fusión RRF + paginación para
   * el plan/interp ACTUALES (lee `plan`/`interp`/`usarSemantica` del scope
   * externo, no por parámetro, para que la re-interpretación "sin comillas"
   * de abajo la use sin duplicar la función). Solo se llama con `plan.texto`
   * no nulo.
   */
  async function computarResultados(): Promise<{
    modo: "and" | "or";
    textoUsado: string;
    total: number;
    totalCoincidencias: number;
    filas: unknown[];
    ftsVacio: boolean;
  }> {
    const textoInicial = plan.texto as string;
    // Cascada FTS(and→or)+semántica: criterio COMPARTIDO con el conteo de
    // la pestaña Constitución de /api/buscar/leyes (articulos-matching.ts)
    // — ver comentario del módulo. `vec` se resuelve acá (con el cache
    // quirky de obtenerVecConsulta, ver comentario más arriba) porque la
    // decisión de cachear/recalcular el vector es del LLAMADOR, no de la
    // función compartida.
    const resultadoCascada = await cascadaArticulos(
      pool,
      textoInicial,
      plan.textoOr,
      plan.fn as FnTsquery,
      interp,
      tipo as TipoNorma | undefined,
      {
        usarSemantica,
        vec: usarSemantica ? await obtenerVecConsulta() : null,
        candidatosFts: CANDIDATOS_FTS,
        candidatosSemantica: CANDIDATOS_SEMANTICA,
        umbralSemantica: UMBRAL_SIM_SEMANTICA,
      }
    );
    const { modo, textoUsado, ftsIds, semIds, ftsVacio } = resultadoCascada;

    const candidatos = [...new Set([...ftsIds, ...semIds])];
    const idsDerogados = await idsPenalizables(candidatos);
    // Solo cambio de tipos (Set → Map): ranking.ts ahora espera el factor
    // por id en el Map, no un factor global suelto — ver JSDoc de
    // OpcionesRRF en ranking.ts.
    const penalizados = armarPenalizadosArticulos(idsDerogados, PENALIZACION_DEROGADA);
    // `q` ya pasó la guardia de null en el handler (parseQ), pero TS no
    // propaga ese estrechamiento dentro de esta closure — el ?? "" es inerte.
    const promovidos = await buscarPromovidos(q ?? "", candidatos);

    // Fusión RRF de ambas ramas → lista completa ordenada por relevancia.
    const { ordenados, origen } = fusionarRRF(ftsIds, semIds, {
      k: RRF_K,
      pesoSemantica: PESO_RAMA_SEMANTICA,
      penalizados,
      promovidos,
    });

    // `total` = tamaño de la lista fusionada: es navegable de punta a punta
    // (toda página es alcanzable). `totalCoincidencias` es el conteo honesto
    // de cuántos artículos machean de verdad — puede superar a `total` cuando
    // la rama FTS se truncó en la ventana de ranking; ahí la UI muestra
    // "N coincidencias · mostrando las M más relevantes".
    const total = ordenados.length;
    const totalCoinc = await totalCoincidenciasCascada(
      pool,
      resultadoCascada,
      plan.fn as FnTsquery,
      interp,
      tipo as TipoNorma | undefined,
      CANDIDATOS_FTS
    );

    const pagina = ordenados.slice(offset, offset + pageSize);

    const filas = (await detalles(pagina, textoUsado)).map(f => ({
      ...f,
      origen: origen.get(f.id) ?? "fts",
    }));

    return { modo, textoUsado, total, totalCoincidencias: totalCoinc, filas, ftsVacio };
  }

  let resultado = await computarResultados();
  let modo: "and" | "or" | "sin_comillas" = resultado.modo;

  // Fallback "sin comillas": misma cascada que en /api/buscar/leyes — si la
  // frase exacta entre comillas no matcheó nada por FTS (ni en AND ni en el
  // OR de arriba), reinterpretamos la query sin las comillas (sinónimos y
  // typos vuelven a jugar) y repetimos toda la cascada FTS+semántica+RRF con
  // el plan nuevo. Se dispara por `ftsVacio`, no por `total === 0`: con
  // semántica activa puede haber candidatos puramente semánticos que dejen
  // `total` > 0 sin que la frase entre comillas haya matcheado texto real.
  // OJO (inconsistencia de cache, ver comentario de obtenerVecConsulta más
  // arriba): la rama FTS SÍ usa el texto reinterpretado (plan.texto nuevo,
  // pasado explícito a cascadaArticulos), pero la rama SEMÁNTICA de este
  // segundo computarResultados() sigue con el vector de la interpretación
  // CON comillas — `obtenerVecConsulta` ya lo cacheó en la primera pasada y
  // no lo recalcula. No se corrige acá (alteraría el comportamiento actual
  // de este endpoint); queda para tratar aparte.
  if (fraseExacta && resultado.ftsVacio) {
    const interpComillas = interp;
    const planComillas = plan;
    interp = await interpretarQuery(q.replace(/"/g, " "), corregirTypos);
    plan = planificarTsquery(interp);
    if (plan.texto) {
      modo = "sin_comillas";
      resultado = await computarResultados();
    } else {
      // Sin comillas no quedó texto ni filtros (frase de puras stopwords):
      // volvemos al plan original, igual criterio que /api/buscar/leyes —
      // `modo` conserva el valor de la vía con comillas (no se reasigna).
      interp = interpComillas;
      plan = planComillas;
    }
  }

  // Nunca reportamos frase_exacta=true si los resultados no provienen de la
  // vía FTS con comillas: ni cuando la cascada pasó a 'sin_comillas', ni
  // cuando la rama FTS quedó vacía y lo que se ve son puros candidatos
  // semánticos (el bug original: total>0 por semántica, pero la frase
  // literal no aparece en ningún resultado).
  const fraseExactaFinal = fraseExacta && modo !== "sin_comillas" && !resultado.ftsVacio;

  res.json({
    ...(await metaBusqueda(q, interp, modo, fraseExactaFinal, tipo, interp.soloAlias)),
    semantica: usarSemantica,
    data: resultado.filas,
    page,
    pageSize,
    total: resultado.total,
    totalCoincidencias: resultado.totalCoincidencias,
    totalPages: Math.max(1, Math.ceil(resultado.total / pageSize)),
  });
  if (registrarLog) registrarBusqueda(req, "articulos", q, modo, resultado.totalCoincidencias);
  };
}
