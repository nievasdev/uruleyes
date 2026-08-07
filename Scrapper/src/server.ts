/**
 * server.ts
 * ──────────────────────────────────────────────────────────
 * Servidor HTTP (Express) que expone la tabla raw vía API REST
 * paginada, para que el frontend (uruleyes-frontend, repo aparte)
 * pueda consultarla sin acceso directo a PostgreSQL.
 *
 * Pensado para correr como servicio independiente: no comparte
 * proceso ni imports con el scraper (backfill/diario), solo la
 * conexión a la misma base de datos.
 * ──────────────────────────────────────────────────────────
 */

import express from "express";
import cors from "cors";
import * as dotenv from "dotenv";
import { pool } from "./db";
import { ejecutarMigraciones } from "./migrations";
import { recargarSinonimosSeguro } from "./sinonimos-db";
import { recargarAliasLeyesSeguro } from "./alias-leyes-db";
import { interpretarQuery, type TipoNorma, type FnTsquery } from "./busqueda";
import { embeberConsulta, semanticaDisponible, precalentarConsultas, estadoPool } from "./embeddings";
import { fusionarRRF } from "./ranking";
import { cascadaArticulos, construirFiltrosArticulos, totalCoincidenciasCascada } from "./articulos-matching";
import { crearLimitador, crearRateLimitPorIp, cacheBusquedaMw, crearVerificadorSecretCliente } from "./middleware";
import { routerAdmin } from "./admin";
import { routerEventos } from "./eventos";
import { routerRaw } from "./raw";
import { routerLeyes } from "./leyes";
import { routerSentencias } from "./sentencias";
import { routerFeedback } from "./feedback";
import { crearHandlerBuscarLeyes } from "./buscar-leyes";
import {
  intEnv,
  floatEnv,
  parsePaginacion,
  registrarBusqueda,
  parseQ,
  parseTipo,
  buscarFactoresAprobados,
  CAMPOS_SENTENCIA_LISTA,
  filtrosSentencias,
  CANDIDATOS_FTS,
  CANDIDATOS_SEMANTICA,
  RRF_K,
  UMBRAL_SIM_SEMANTICA,
  PENALIZACION_DEROGADA,
  corregirTypos,
  haySemantica,
  planificarTsquery,
  metaBusqueda,
} from "./server-comun";

dotenv.config();

const app = express();

const corsOrigin = process.env.CORS_ORIGIN?.trim();
app.use(
  cors({
    origin: corsOrigin ? corsOrigin.split(",").map(o => o.trim()) : true,
  })
);

// Detrás del Cloudflare Tunnel el request llega vía un proxy local: sin esto,
// req.ip devuelve la IP del proxy (siempre la misma) en vez de la del
// cliente. `trust proxy = 1` confía en el primer hop (el túnel local) y hace
// que Express derive req.ip de X-Forwarded-For. Igual criterio que
// middleware.ts (que además prioriza CF-Connecting-IP, el header que
// Cloudflare siempre agrega).
app.set("trust proxy", 1);

// Secret de cliente (deterrente, no auth de usuarios — ver comentario en
// middleware.ts): va ANTES de los rate limiters y el caché de búsqueda, así
// un request sin secret no consume cupo de in-flight ni llena ninguna caché.
// Se lee process.env.CLIENT_SECRET acá (no una vez al importar el módulo)
// por consistencia con el resto del archivo; off por defecto sin la env var.
app.use(crearVerificadorSecretCliente(process.env.CLIENT_SECRET));

// Solo POST /api/feedback manda body JSON; un límite chico evita que un
// cliente mande payloads gigantes a un endpoint pensado para {q, articuloId}.
app.use(express.json({ limit: "10kb" }));

/**
 * Back-pressure: limita los requests en vuelo de las rutas pesadas
 * (búsqueda). En sobrecarga responde 503 + Retry-After al instante, en
 * vez de encolar todo hasta el timeout y degradar la latencia de todos
 * (ver docs/prueba-carga.md). El cap por env permite ajustarlo a la
 * capacidad real del hardware.
 */
const MAX_INFLIGHT_BUSQUEDA = parseInt(process.env.MAX_INFLIGHT_BUSQUEDA ?? "150", 10);

/**
 * Rate limit por IP en /api/buscar: además de la limitación a nivel de
 * Cloudflare (edge), esta es una segunda capa que no depende de un servicio
 * externo. Una búsqueda real de un usuario no dispara más de un puñado de
 * requests por minuto (autocompletado + resultado), así que el tope es
 * generoso para uso legítimo pero corta un cliente scrapeando en loop.
 */
const MAX_BUSQUEDAS_POR_MINUTO = parseInt(process.env.MAX_BUSQUEDAS_POR_MINUTO ?? "30", 10);

// crearLimitador (back-pressure), crearRateLimitPorIp y cacheBusquedaMw viven
// en ./middleware (sin dependencias de DB) para poder testearlos en unidad.

// Orden en /api/buscar: rate limit por IP (barato, corta abuso antes que nada)
// → caché+coalescing (sirve hits sin gastar cupo) → back-pressure → handler.
// `limitarBusqueda` se guarda en una variable (en vez de crearLimitador(...)
// inline) porque el canal interno /api/admin/buscar/* reusa esta MISMA
// instancia — misma protección de cupo en vuelo para Postgres sin importar
// si la búsqueda viene del público o de un curl de testing (ver más abajo,
// donde se montan las rutas de routerAdmin).
const limitarBusqueda = crearLimitador(MAX_INFLIGHT_BUSQUEDA);
app.use("/api/buscar", crearRateLimitPorIp(MAX_BUSQUEDAS_POR_MINUTO, 60_000));
app.use("/api/buscar", cacheBusquedaMw);
app.use("/api/buscar", limitarBusqueda);

/**
 * `/health` y `POST /api/eventos` (beacon de analítica de navegación):
 * router aparte, ver src/eventos.ts — rutas absolutas, montado sin prefijo.
 */
app.use(routerEventos);

/**
 * Endpoints de administración interna (panel interno, no públicos):
 * lectura + agregados de busquedas_log, protegidos por X-Admin-Key
 * (ver src/admin.ts). Módulo aparte porque este archivo ya es grande.
 */
app.use("/api/admin", routerAdmin);

/**
 * Endpoints de lectura de las tablas raw / normalizada `leyes` / sentencias
 * (no-búsqueda) / feedback: cada uno en su propio router hermano (ver
 * src/raw.ts, src/leyes.ts, src/sentencias.ts, src/feedback.ts). Montados
 * ANTES de las rutas de búsqueda que quedan más abajo en este archivo (no
 * hay solapamiento de paths, así que el orden entre ellos es indiferente).
 */
app.use("/api/raw", routerRaw);
app.use("/api/leyes", routerLeyes);
app.use("/api/sentencias", routerSentencias);
app.use("/api", routerFeedback);

/**
 * Reescribe q uniendo sus términos con OR, para el fallback cuando
 * la búsqueda AND (websearch_to_tsquery exige todos los términos)
 * devuelve 0 resultados. Las frases entre comillas se preservan.
 * Ej: 'plazo para reclamar despido' -> 'plazo or reclamar or despido'
 */
/**
 * Peso de la rama semántica en el RRF (la FTS pesa 1). Con 0.5, un hit
 * solo-semántico rankea como un hit FTS de posición ~2x: la semántica
 * complementa a la búsqueda por palabras, no compite de igual a igual
 * — reduce el ruido de candidatos cercanos-en-coseno pero irrelevantes
 * (presupuestos, rendiciones de cuentas con vocabulario laboral).
 */
const PESO_RAMA_SEMANTICA = floatEnv("BUSCAR_PESO_RAMA_SEMANTICA", 0.5);
// CANDIDATOS_FTS, CANDIDATOS_SEMANTICA, RRF_K, UMBRAL_SIM_SEMANTICA y
// PENALIZACION_DEROGADA (perillas compartidas por /api/buscar/leyes y
// /api/buscar/articulos) viven en server-comun.ts desde la Etapa 3 del
// refactor — importadas arriba. Las perillas propias de la unidad NORMA
// (UMBRAL_SIM_SEMANTICA_LEYES, PESO_RAMA_SEMANTICA_LEYES,
// CANDIDATOS_SEMANTICA_LEYES, PENALIZACION_MODIFICATORIA_LEYES,
// PROMOVER_TITULO_EXACTO_LEYES) se mudaron a buscar-leyes.ts junto con el
// handler que las usa.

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

// `buscarFactoresAprobados` vive en server-comun.ts (Etapa 2 del refactor,
// ver PLAN-REFACTOR-BACKEND.md regla 4): la comparten los dos handlers de
// búsqueda de este archivo (leyes/articulos) Y ya no vive acá sola —
// importada arriba.

// crearHandlerBuscarLeyes (/api/buscar/leyes) vive en buscar-leyes.ts desde
// la Etapa 3 del refactor (PLAN-REFACTOR-BACKEND.md) — importado arriba.
app.get("/api/buscar/leyes", crearHandlerBuscarLeyes(true));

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
function crearHandlerBuscarArticulos(registrarLog: boolean) {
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
    const params: unknown[] = [ids];
    let columnas = `NULL::float AS rank, left(a.texto, 300) AS fragmento`;
    if (textoTsquery && plan.fn) {
      params.push(textoTsquery);
      const expr = `${plan.fn}('spanish_unaccent', $2)`;
      columnas = `ts_rank(a.tsv, ${expr}) AS rank,
                  ts_headline('spanish_unaccent', a.texto, ${expr},
                              'MaxWords=35, MinWords=15, MaxFragments=2, FragmentDelimiter= … ') AS fragmento`;
    }
    const filasRes = await pool.query(
      `SELECT a.id, a.fuente_id, a.ordinal, a.numero, a.texto, a.notas, a.origen_texto, a.derogado_por,
              l.numero_ley, l.tipo_norma, l.anio_norma, l.titulo, l.fecha_promulgacion,
              l.vigencia, l.derogada_por, ${columnas}
       FROM leyes_articulos a
       JOIN leyes l ON l.fuente_id = a.fuente_id
       WHERE a.id = ANY($1::int[])
       ORDER BY array_position($1::int[], a.id)`,
      params
    );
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
    const factoresPorFuente = await buscarFactoresAprobados(qOriginal, usarSemantica, obtenerVecConsulta);
    // Alias de fuente_id (los códigos): mismo mecanismo de mapeo id→fuente_id
    // que el boost de feedback, pero acá el factor es fijo (BOOST_ALIAS_FUENTE)
    // en vez de venir de votos — así que una sola query cubre ambos casos.
    if (factoresPorFuente.size === 0 && !interp.fuenteIdPromovido) return promovidos;
    try {
      const r = await pool.query<{ id: number; fuente_id: string }>(
        `SELECT id, fuente_id FROM leyes_articulos WHERE id = ANY($1)`,
        [candidatosIds]
      );
      for (const fila of r.rows) {
        let factor = factoresPorFuente.get(fila.fuente_id);
        if (fila.fuente_id === interp.fuenteIdPromovido) {
          factor = Math.max(factor ?? 1, BOOST_ALIAS_FUENTE);
        }
        if (factor !== undefined) promovidos.set(fila.id, factor);
      }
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
    const penalizados = new Map([...idsDerogados].map(id => [id, PENALIZACION_DEROGADA]));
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

app.get("/api/buscar/articulos", crearHandlerBuscarArticulos(true));

// ────────────────────────────────────────────────────────────
// Jurisprudencia (sentencias BJN: SCJ + Tribunales de Apelaciones)
// ────────────────────────────────────────────────────────────

/**
 * Búsqueda de jurisprudencia. Determinista, sobre sentencias.tsv
 * (resumen y descriptores curados en peso A, procedimiento B, texto C):
 *   - pasa por el mismo intérprete de query que las leyes (fechas
 *     relativas, sinónimos coloquial→legal, corrección de typos);
 *   - "ley 19.889" o q numérico puro NO se busca como texto: devuelve
 *     las sentencias que CITAN esa norma (sentencias_citas) — modo='citas';
 *   - texto conceptual: cascada AND→OR igual que /api/buscar/leyes;
 *   - el rank multiplica por la importancia curada de la BJN
 *     (ALTA ×1.15, BAJA ×0.9) — señal editorial, no mágica.
 * Filtros extra por query param: sede, importancia, tipo, y los de
 * fecha que el intérprete saque de la q ("después de 2020"...).
 */
/**
 * Factoría del handler de /api/buscar/sentencias — mismo motivo que
 * crearHandlerBuscarLeyes/crearHandlerBuscarArticulos: `registrarLog`
 * condiciona la única llamada a registrarBusqueda, centralizada en el
 * closure `responder` de más abajo (todos los modos — citas/filtros/and/or —
 * pasan por ahí), sin duplicar la lógica de búsqueda de sentencias.
 */
function crearHandlerBuscarSentencias(registrarLog: boolean) {
  return async (req: express.Request, res: express.Response) => {
  const q = parseQ(req, res);
  if (q === null) return;
  const { page, pageSize } = parsePaginacion(req.query);

  try {
    const interp = await interpretarQuery(q, corregirTypos);
    const params: unknown[] = [];
    const clausulas = filtrosSentencias(req, res, params);
    if (clausulas === null) return;

    if (interp.fechaDesde) {
      params.push(interp.fechaDesde);
      clausulas.push(`s.fecha_sentencia >= $${params.length}`);
    }
    if (interp.fechaHasta) {
      params.push(interp.fechaHasta);
      clausulas.push(`s.fecha_sentencia <= $${params.length}`);
    }

    const responder = async (
      modo: "and" | "or" | "filtros" | "sin_comillas" | "citas",
      total: number,
      data: unknown[]
    ) => {
      res.json({
        ...(await metaBusqueda(q, interp, modo, false)),
        data,
        page,
        pageSize,
        total,
        totalPages: Math.ceil(total / pageSize),
      });
      if (registrarLog) registrarBusqueda(req, "sentencias", q, modo, total);
    };

    // ── Identificador de norma → sentencias que la citan ──
    if (interp.numeroLey !== null || (interp.numeroDecreto !== null && interp.anioDecreto !== null)) {
      const esLey = interp.numeroLey !== null;
      params.push(esLey ? interp.numeroLey : interp.numeroDecreto);
      const idxNum = params.length;
      let citaWhere: string;
      if (esLey) {
        citaWhere = `c.tipo_norma IN ('ley', 'decreto_ley') AND c.numero_norma = $${idxNum}`;
      } else {
        params.push(interp.anioDecreto);
        citaWhere = `c.tipo_norma = 'decreto' AND c.numero_norma = $${idxNum} AND c.anio_norma = $${params.length}`;
      }
      const where = ["TRUE", ...clausulas].join(" AND ");
      const total = await pool.query<{ n: string }>(
        `
        SELECT count(DISTINCT s.id) AS n
        FROM sentencias s JOIN sentencias_citas c ON c.sentencia_id = s.id
        WHERE ${citaWhere} AND ${where}
        `,
        params
      );
      params.push(pageSize, (page - 1) * pageSize);
      const filas = await pool.query(
        `
        -- DISTINCT ON (s.id) exige que el ORDER BY interno arranque por s.id,
        -- así que el orden real (importancia/fecha) se aplica afuera, en subquery.
        SELECT * FROM (
          SELECT DISTINCT ON (s.id) ${CAMPOS_SENTENCIA_LISTA}, c.articulo AS articulo_citado
          FROM sentencias s JOIN sentencias_citas c ON c.sentencia_id = s.id
          WHERE ${citaWhere} AND ${where}
          ORDER BY s.id DESC, c.articulo NULLS LAST
        ) t
        ORDER BY CASE t.importancia WHEN 'ALTA' THEN 0 WHEN 'MEDIA' THEN 1 WHEN 'BAJA' THEN 2 ELSE 3 END,
                 t.fecha_sentencia DESC NULLS LAST
        LIMIT $${params.length - 1} OFFSET $${params.length}
        `,
        params
      );
      responder("citas", parseInt(total.rows[0].n, 10), filas.rows);
      return;
    }

    // ── Texto conceptual → FTS con cascada AND→OR ──
    const plan = planificarTsquery(interp);
    if (!plan.fn || !plan.texto) {
      // Solo filtros (fechas/sede): listado ordenado por fecha.
      const where = clausulas.length > 0 ? `WHERE ${clausulas.join(" AND ")}` : "";
      const total = await pool.query<{ n: string }>(
        `SELECT count(*) AS n FROM sentencias s ${where}`,
        params
      );
      params.push(pageSize, (page - 1) * pageSize);
      const filas = await pool.query(
        `
        SELECT ${CAMPOS_SENTENCIA_LISTA}
        FROM sentencias s ${where}
        ORDER BY s.fecha_sentencia DESC NULLS LAST, s.id DESC
        LIMIT $${params.length - 1} OFFSET $${params.length}
        `,
        params
      );
      responder("filtros", parseInt(total.rows[0].n, 10), filas.rows);
      return;
    }

    const ejecutarFts = async (texto: string) => {
      const paramsFts = [...params, texto];
      const idxTsq = paramsFts.length;
      const where = [`s.tsv @@ ${plan.fn}('spanish_unaccent', $${idxTsq})`, ...clausulas].join(" AND ");
      const total = await pool.query<{ n: string }>(
        `SELECT count(*) AS n FROM sentencias s WHERE ${where}`,
        paramsFts
      );
      const n = parseInt(total.rows[0].n, 10);
      if (n === 0) return { n, filas: [] as unknown[] };
      paramsFts.push(pageSize, (page - 1) * pageSize);
      const filas = await pool.query(
        `
        SELECT ${CAMPOS_SENTENCIA_LISTA},
               ts_rank(s.tsv, ${plan.fn}('spanish_unaccent', $${idxTsq})) *
                 CASE s.importancia WHEN 'ALTA' THEN 1.15 WHEN 'BAJA' THEN 0.9 ELSE 1.0 END AS rank,
               ts_headline('spanish_unaccent', left(coalesce(s.texto, s.resumen, ''), 15000),
                           ${plan.fn}('spanish_unaccent', $${idxTsq}),
                           'MaxFragments=2, MaxWords=25, MinWords=10') AS fragmento
        FROM sentencias s
        WHERE ${where}
        ORDER BY rank DESC, s.fecha_sentencia DESC NULLS LAST
        LIMIT $${paramsFts.length - 1} OFFSET $${paramsFts.length}
        `,
        paramsFts
      );
      return { n, filas: filas.rows };
    };

    let modo: "and" | "or" = "and";
    let resultado = await ejecutarFts(plan.texto);
    if (resultado.n === 0 && plan.textoOr) {
      modo = "or";
      resultado = await ejecutarFts(plan.textoOr);
    }
    responder(modo, resultado.n, resultado.filas);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Error buscando sentencias" });
  }
  };
}

app.get("/api/buscar/sentencias", crearHandlerBuscarSentencias(true));

/**
 * Canal interno de búsqueda (/api/admin/buscar/*): MISMA lógica que los
 * endpoints públicos de arriba (crearHandlerBuscarX(false) — no duplica
 * nada), solo que no registra nada en busquedas_log, para que las búsquedas
 * internas de testing/diagnóstico (vía curl o el panel) no contaminen las
 * métricas de uso real. Autenticación (X-Admin-Key) y rate limit por IP ya
 * quedan aplicados por routerAdmin.use(authAdmin)/crearRateLimitPorIp en
 * admin.ts (se registran al importar ese módulo, ANTES de estas rutas).
 * Mismo limitador de concurrencia (in-flight) que /api/buscar: protege a
 * Postgres sin importar quién busca. Sin cacheBusquedaMw ni Cache-Control
 * público: son datos que deben verse siempre frescos (igual que el resto de
 * /api/admin, ver admin.ts) — cachear acá escondería resultados de testing
 * bajo una entrada de caché pensada para tráfico público.
 */
routerAdmin.get("/buscar/leyes", limitarBusqueda, crearHandlerBuscarLeyes(false));
routerAdmin.get("/buscar/articulos", limitarBusqueda, crearHandlerBuscarArticulos(false));
routerAdmin.get("/buscar/sentencias", limitarBusqueda, crearHandlerBuscarSentencias(false));

/**
 * Middleware de error central: cualquier excepción no atrapada en un handler
 * async (p. ej. un error de Postgres o un statement_timeout) cae acá. Express 5
 * reenvía las promesas rechazadas a este handler. Logueamos server-side y
 * respondemos un 500 genérico — nunca filtramos el stack al cliente.
 * Debe ir DESPUÉS de todas las rutas (firma de 4 args = error handler).
 */
app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error("Error no manejado:", err);
  if (!res.headersSent) res.status(500).json({ error: "Error interno" });
});

/**
 * Devuelve la app Express ya configurada (CORS + rutas + middleware de error)
 * SIN ponerla a escuchar. Desacoplar la configuración del `listen()` permite
 * testear la API de integración con supertest (sin abrir un puerto). La
 * instancia se arma una vez al importar el módulo.
 */
export function crearApp(): express.Express {
  return app;
}

const PORT = intEnv("PORT", 4000);

/**
 * Consultas frecuentes para pre-calentar la caché de embeddings al arrancar:
 * carga el modelo en los workers y deja cacheadas las búsquedas más comunes,
 * para que el primer usuario no pague la carga perezosa (~2 s) ni el miss.
 * Se pasan por interpretarQuery para cachear la MISMA clave (texto conceptual)
 * que usarán los requests reales.
 */
const QUERIES_POPULARES = [
  "despido", "despido indirecto", "indemnización por despido", "licencia por maternidad",
  "accidente de trabajo", "horas extras", "aguinaldo", "seguro de paro", "acoso laboral",
  "teletrabajo", "arrendamiento de vivienda", "desalojo", "pensión alimenticia", "divorcio",
  "tenencia de menores", "violencia doméstica", "herencia", "impuesto a la renta", "IVA",
  "defensa del consumidor", "protección de datos personales", "jubilación", "daños y perjuicios",
];

async function precalentar() {
  try {
    if (!(await semanticaDisponible())) return; // sin pgvector no se usan embeddings
    const conceptuales: string[] = [];
    for (const q of QUERIES_POPULARES) {
      const interp = await interpretarQuery(q, corregirTypos);
      if (interp.textoConceptual) conceptuales.push(interp.textoConceptual);
    }
    await precalentarConsultas(conceptuales);
    if (estadoPool() !== "activo") {
      console.warn(
        `  ✗ Pool de embeddings NO ACTIVO (estado: ${estadoPool()}) — la inferencia de` +
          ` embeddings está corriendo en el proceso principal del API, no en workers.` +
          ` Bajo ráfaga eso carga el event loop y puede degradar la latencia de` +
          ` /api/buscar/*. Es un problema de CONFIGURACIÓN del worker (revisar` +
          ` execArgv en src/embeddings.ts), no una falla puntual — no se va a` +
          ` autorresolver reintentando.`
      );
    }
  } catch (e) {
    console.warn(`  ⚠ Pre-calentamiento omitido: ${(e as Error).message}`);
  }
}

/** Arranca el servidor HTTP. Solo se llama cuando este archivo es el entry point. */
export function iniciarServidor(port = PORT) {
  return app.listen(port, () => {
    console.log(`API escuchando en http://localhost:${port}`);
    precalentar(); // en segundo plano: no bloquea el arranque
  });
}

// Levantamos el servidor solo si se ejecuta directamente (tsx src/server.ts),
// no cuando el módulo se importa desde un test de integración (que corre sus
// propias migraciones contra la base efímera antes de usar crearApp()).
// Las migraciones corren acá porque server.ts es el único entry point en el
// container Docker: a diferencia del scraper (index.ts), nadie más las dispara
// en ese entorno, así que una DB nueva (prep/prod) se auto-provisiona al arrancar.
if (require.main === module) {
  ejecutarMigraciones()
    .then(() => recargarSinonimosSeguro())
    .then(() => recargarAliasLeyesSeguro())
    .then(() => iniciarServidor())
    .catch(e => {
      console.error("Error fatal corriendo migraciones:", e);
      process.exit(1);
    });
}
