/**
 * server-comun.ts
 * ──────────────────────────────────────────────────────────
 * Helpers compartidos entre routers del API (server.ts, admin.ts…):
 * paginación, caché en memoria del detalle de ley, hash de IP y logging
 * fire-and-forget de búsquedas/eventos, y los parsers de query params
 * comunes a los endpoints de búsqueda.
 *
 * Etapa 1 del refactor (ver PLAN-REFACTOR-BACKEND.md): MUDANZA pura desde
 * server.ts, sin cambios de comportamiento ni de firmas — el código es
 * idéntico al que vivía ahí, solo cambió de archivo.
 * ──────────────────────────────────────────────────────────
 */

import express from "express";
import * as crypto from "node:crypto";
import { pool } from "../comun/db";
import { normalizarParaFeedback, type TipoNorma, type QueryInterpretada, type CorrectorTypos } from "./buscar/interpretar";
import type { EventoValidado } from "./eventos";
import { vectorALiteral, semanticaDisponible } from "../comun/embeddings/pool";
import { factorBoost } from "./buscar/ranking";
import { crearLimitador } from "./middleware";

const MAX_PAGE_SIZE = 100;
const DEFAULT_PAGE_SIZE = 20;

/** parseInt de una variable de entorno con guardia de NaN (cae al default). */
export function intEnv(nombre: string, def: number): number {
  const v = parseInt(process.env[nombre] ?? "", 10);
  return Number.isFinite(v) ? v : def;
}

/** Igual que intEnv pero para perillas fraccionarias (umbrales, pesos). */
export function floatEnv(nombre: string, def: number): number {
  const v = parseFloat(process.env[nombre] ?? "");
  return Number.isFinite(v) ? v : def;
}

export function parsePaginacion(query: express.Request["query"]): { page: number; pageSize: number } {
  const page = Math.max(1, parseInt(String(query.page ?? "1"), 10) || 1);
  const pageSizeRaw = parseInt(String(query.pageSize ?? DEFAULT_PAGE_SIZE), 10) || DEFAULT_PAGE_SIZE;
  const pageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, pageSizeRaw));
  return { page, pageSize };
}

/**
 * Caché en memoria del detalle de ley (`/api/leyes/:id`). Las leyes
 * normalizadas casi no cambian (solo al reprocesar), así que servir el
 * mismo objeto evita rearmar ley+artículos en cada request — gran parte
 * del tráfico del escenario real son estas consultas. LRU con TTL: clave
 * = fuente_id, se descarta el más viejo al pasar el tope. Ver
 * docs/prueba-carga.md.
 */
const CACHE_LEY_MAX = intEnv("CACHE_LEY_MAX", 2000);
export const CACHE_LEY_TTL_MS = parseInt(process.env.CACHE_LEY_TTL_MS ?? "300000", 10); // 5 min
const cacheLey = new Map<string, { hasta: number; valor: unknown }>();

export function leyCacheGet(fuenteId: string): unknown | undefined {
  const e = cacheLey.get(fuenteId);
  if (!e) return undefined;
  if (Date.now() > e.hasta) { cacheLey.delete(fuenteId); return undefined; }
  cacheLey.delete(fuenteId); cacheLey.set(fuenteId, e); // MRU
  return e.valor;
}

export function leyCacheSet(fuenteId: string, valor: unknown): void {
  cacheLey.set(fuenteId, { hasta: Date.now() + CACHE_LEY_TTL_MS, valor });
  if (cacheLey.size > CACHE_LEY_MAX) {
    cacheLey.delete(cacheLey.keys().next().value as string);
  }
}

/** Sirve el detalle de ley cacheado ANTES del limitador (un hit no gasta cupo). */
export function servirLeyCacheada(req: express.Request, res: express.Response, next: express.NextFunction) {
  const cacheado = leyCacheGet(String(req.params.fuenteId));
  if (cacheado !== undefined) {
    res.set("Cache-Control", `public, max-age=${Math.floor(CACHE_LEY_TTL_MS / 1000)}`);
    res.set("X-Cache", "HIT");
    res.json(cacheado);
    return;
  }
  next();
}

/**
 * Salt para el hash de IPs (log de búsquedas + feedback): nunca se guarda la
 * IP cruda, solo sha256(ip + salt). El salt por env permite rotarlo (invalida
 * la correlación histórica de IPs) sin tocar código. El default es un valor
 * aleatorio fijo (no adivinable como lo era "uruleyes"): el repo es privado,
 * así que sirve como salt real sin exigir configuración — pero OJO: cambiarlo
 * (o setear FEEDBACK_SALT) después de tener votos/logs reales huérfana todos
 * los ip_hash existentes (dedup y usuariosUnicos cuentan de cero).
 */
const FEEDBACK_SALT = process.env.FEEDBACK_SALT ?? "a2d54c9ca2426cd4dd8f14a08feba21bf2c7c441ba52b790";

/** IP real del cliente, priorizando el header de Cloudflare (ver trust proxy arriba). */
export function ipReal(req: express.Request): string {
  return (req.headers["cf-connecting-ip"] as string | undefined) ?? req.ip ?? "desconocida";
}

/** sha256(ip + FEEDBACK_SALT) en hex — la IP cruda nunca se loguea ni se guarda.
 * Exportada para que los tests de integración calculen hashes esperados sin
 * duplicar el salt (única fuente de verdad acá). */
export function hashIp(ip: string): string {
  return crypto.createHash("sha256").update(`${ip}${FEEDBACK_SALT}`).digest("hex");
}

/**
 * Registra una búsqueda en busquedas_log, fire-and-forget: se llama DESPUÉS
 * de res.json() (nunca antes, nunca con await) para que un fallo o una
 * lentitud del INSERT jamás afecten la respuesta al cliente. El catch solo
 * loguea a consola.
 *
 * `total` debe ser siempre el conteo de COINCIDENCIAS reales (equivalente al
 * `count(*)` exacto que se guardaba antes de la búsqueda híbrida), NUNCA el
 * tamaño de la lista navegable devuelta al cliente — en /api/buscar/leyes y
 * /api/buscar/articulos eso significa pasar `resultado.totalCoincidencias`,
 * no `resultado.total` (la ventana de candidatos, topeada a ~250). Así la
 * columna significa lo mismo en los cuatro endpoints y sigue siendo
 * comparable con lo que se registró antes de la híbrida. El único consumidor
 * real de esta columna hoy es la métrica `total = 0` ("sin resultados") de
 * /api/admin/busquedas/agregados, que es insensible a esta diferencia (ambos
 * valores dan 0 exactamente en el mismo caso) — pero la magnitud sí cambia
 * en el resto de los casos, y por eso importa cuál de los dos se guarda acá.
 */
export function registrarBusqueda(
  req: express.Request,
  endpoint: "leyes" | "articulos" | "sentencias",
  q: string,
  modo: string | undefined,
  total: number | undefined
): void {
  const ipHash = hashIp(ipReal(req));
  const qNormalizada = normalizarParaFeedback(q);
  pool
    .query(
      `INSERT INTO busquedas_log (ip_hash, q, q_normalizada, endpoint, modo, total)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [ipHash, q.slice(0, 500), qNormalizada, endpoint, modo ?? null, total ?? null]
    )
    .catch(err => console.warn(`⚠ No se pudo loguear la búsqueda: ${(err as Error).message}`));
}

/**
 * Registra un evento de navegación (click/dwell) en eventos_navegacion,
 * mismo patrón fire-and-forget que registrarBusqueda: se llama DESPUÉS de
 * responder, nunca con await. q_normalizada se computa acá (server-side,
 * nunca se confía en el cliente) con el mismo pipeline que busquedas_log y
 * feedback_relevancia, para poder cruzar las tres tablas por esa columna.
 */
export function registrarEvento(req: express.Request, evento: EventoValidado): void {
  const ipHash = hashIp(ipReal(req));
  const qNormalizada = normalizarParaFeedback(evento.q);
  pool
    .query(
      `INSERT INTO eventos_navegacion
         (ip_hash, tipo, q, q_normalizada, endpoint, fuente_id, articulo_id, posicion, dwell_ms)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        ipHash,
        evento.tipo,
        evento.q,
        qNormalizada,
        evento.endpoint,
        evento.fuenteId,
        evento.articuloId,
        evento.posicion,
        evento.dwellMs,
      ]
    )
    .catch(err => console.warn(`⚠ No se pudo loguear el evento: ${(err as Error).message}`));
}

/** Valida y devuelve el término de búsqueda, o responde 400 y devuelve null. */
export function parseQ(req: express.Request, res: express.Response): string | null {
  const q = String(req.query.q ?? "").trim();
  if (!q) {
    res.status(400).json({ error: "Falta el parámetro q (texto a buscar)" });
    return null;
  }
  return q;
}

const TIPOS_NORMA_VALIDOS: readonly TipoNorma[] = ["ley", "decreto", "constitucion"];

/**
 * Valida el parámetro opcional `tipo` (filtro Todos/Leyes/Decretos en el
 * frontend). Sin `tipo` -> undefined (sin filtrar, comportamiento previo).
 * Devuelve `false` (y ya respondió 400) si viene un valor no reconocido.
 */
export function parseTipo(req: express.Request, res: express.Response): TipoNorma | undefined | false {
  const raw = req.query.tipo;
  if (raw === undefined) return undefined;
  const tipo = String(raw).trim().toLowerCase();
  if (!TIPOS_NORMA_VALIDOS.includes(tipo as TipoNorma)) {
    res.status(400).json({ error: `Parámetro tipo inválido (usar: ${TIPOS_NORMA_VALIDOS.join("|")})` });
    return false;
  }
  return tipo as TipoNorma;
}

/**
 * Umbral de similitud coseno para que un feedback aprobado boostee vía
 * fallback semántico (sin match exacto de q_normalizada). Más exigente que
 * UMBRAL_SIM_SEMANTICA (0.85) porque acá no hay cascada AND→OR de respaldo:
 * si el umbral es laxo, se promovería una norma por una query apenas
 * parecida. Ver JSDoc de buscarFactoresAprobados.
 */
const UMBRAL_SIM_FEEDBACK = 0.92;

/**
 * Mapa fuente_id → factor de boost para propuestas de feedback APROBADAS
 * cuya q_normalizada matchea la query actual (exacto primero; si no hay
 * ninguno y hay embeddings operativos, cae a similitud coseno del embedding
 * de la query >= UMBRAL_SIM_FEEDBACK). Compartida por los handlers de
 * búsqueda de leyes y artículos (que hoy siguen viviendo en server.ts,
 * Etapas 3/4 del refactor) — cada uno decide cómo mapear fuente_id a su
 * propia unidad de resultado (norma completa vs. artículos candidatos).
 * Nunca rompe la búsqueda: cualquier error se atrapa y degrada a "sin boost".
 *
 * `obtenerVecClave` DEBE devolver el embedding de la CLAVE NORMALIZADA
 * (`normalizarParaFeedback(q)`), no el del texto conceptual: `q_embedding` se
 * guarda sobre la clave (ver POST /api/feedback), así que comparar contra el
 * texto crudo mide dos representaciones distintas. Estuvo así desde que se
 * agregó y no se notaba porque el fallback es silencioso: sin match exacto,
 * simplemente no hay boost.
 *
 * Ojo con el alcance del arreglo, que está MEDIDO y no es "no disparaba
 * nunca": la comparación cruzada DEGRADA la similitud, no la anula. Contra la
 * réplica de producción con el ancla "recibo de sueldo", entre claves
 * normalizadas las paráfrasis útiles dan 0.9208-0.9547 y los controles
 * 0.8350-0.8678; entre textos crudos las mismas paráfrasis caen a
 * 0.8693-0.8920 y quedan MEZCLADAS con los controles (0.8797) — el relleno
 * funcional ("mi jefe no me quiere dar…") domina el vector. Con otras anclas
 * varias paráfrasis superaban el umbral por los dos caminos. O sea: disparaba
 * MENOS de lo que debía.
 *
 * Por eso la clave normalizada es la representación correcta a los dos lados,
 * y por eso vale la inferencia extra que cuesta (el vector de la búsqueda
 * semántica, que embebe `interp.textoConceptual`, no sirve acá).
 *
 * Etapa 2 del refactor (ver PLAN-REFACTOR-BACKEND.md, regla 4): vive acá y no
 * en feedback.ts porque feedback.ts NO la usa (calcula su propio embedding al
 * votar) — la comparten crearHandlerBuscarLeyes/crearHandlerBuscarArticulos,
 * que quedan en server.ts por ahora.
 */
export async function buscarFactoresAprobados(
  qOriginal: string,
  usarSemantica: boolean,
  obtenerVecClave: () => Promise<number[]>
): Promise<Map<string, number>> {
  const factores = new Map<string, number>();
  const qNormalizada = normalizarParaFeedback(qOriginal);
  if (!qNormalizada) return factores;
  try {
    const exacto = await pool.query<{ fuente_id: string; votos: number }>(
      `SELECT fuente_id, votos FROM feedback_relevancia WHERE q_normalizada = $1 AND estado = 'aprobada'`,
      [qNormalizada]
    );
    let filas = exacto.rows;
    if (filas.length === 0 && usarSemantica) {
      const vec = await obtenerVecClave();
      const sem = await pool.query<{ fuente_id: string; votos: number }>(
        `SELECT fuente_id, votos FROM feedback_relevancia
         WHERE estado = 'aprobada' AND q_embedding IS NOT NULL
           AND 1 - (q_embedding <=> $1::vector) >= $2
         ORDER BY q_embedding <=> $1::vector
         LIMIT 20`,
        [vectorALiteral(vec), UMBRAL_SIM_FEEDBACK]
      );
      filas = sem.rows;
    }
    for (const fila of filas) {
      const factor = factorBoost(fila.votos);
      factores.set(fila.fuente_id, Math.max(factores.get(fila.fuente_id) ?? 1, factor));
    }
  } catch (e) {
    console.warn(`⚠ Boost de feedback omitido: ${(e as Error).message}`);
  }
  return factores;
}

/**
 * Back-pressure para el detalle de sentencia (`/api/sentencias/:id`) y para
 * `/api/leyes/:id/sentencias`: mismo criterio que `limitarLey` (definido en
 * leyes.ts) pero instancia PROPIA (contador de in-flight independiente) —
 * comparten el mismo tope numérico pero no el mismo cupo.
 *
 * Etapa 2 del refactor: vive acá porque la comparten dos routers hermanos
 * (`sentencias.ts` para `/api/sentencias/:id` y `leyes.ts` para
 * `/api/leyes/:id/sentencias`) — no es exclusiva de ninguno de los dos.
 */
const MAX_INFLIGHT_LEY = parseInt(process.env.MAX_INFLIGHT_LEY ?? "200", 10);
export const limitarSentencia = crearLimitador(MAX_INFLIGHT_LEY);

/** Columnas de listado de sentencias: nunca el texto entero (2k-30k chars). */
export const CAMPOS_SENTENCIA_LISTA = `
  s.id, s.fuente_id, s.numero, s.anio, s.sede, s.tipo, s.importancia,
  s.fecha_sentencia, s.iue, s.procedimiento, s.materias, s.redactores,
  s.descriptores, s.resumen, length(s.texto) AS texto_length`;

const IMPORTANCIAS_VALIDAS = ["ALTA", "MEDIA", "BAJA"];
const TIPOS_SENTENCIA_VALIDOS = ["DEFINITIVA", "INTERLOCUTORIA"];

/**
 * Filtros comunes de sentencias por query param: sede (contiene,
 * case-insensitive — los nombres de sede son largos y nadie los tipea
 * exactos), importancia y tipo (valores cerrados → 400 si no validan).
 * Devuelve null si respondió un 400.
 *
 * Compartida por `/api/sentencias` (sentencias.ts) y
 * `crearHandlerBuscarSentencias` (server.ts, Etapa 4 del refactor).
 */
export function filtrosSentencias(
  req: express.Request,
  res: express.Response,
  params: unknown[]
): string[] | null {
  const clausulas: string[] = [];
  if (req.query.sede !== undefined) {
    params.push(`%${String(req.query.sede).replace(/[%_]/g, "\\$&")}%`);
    clausulas.push(`s.sede ILIKE $${params.length}`);
  }
  if (req.query.importancia !== undefined) {
    const imp = String(req.query.importancia).toUpperCase();
    if (!IMPORTANCIAS_VALIDAS.includes(imp)) {
      res.status(400).json({ error: `Parámetro importancia inválido (usar: ${IMPORTANCIAS_VALIDAS.join("|")})` });
      return null;
    }
    params.push(imp);
    clausulas.push(`s.importancia = $${params.length}`);
  }
  if (req.query.tipo !== undefined) {
    const tipo = String(req.query.tipo).toUpperCase();
    if (!TIPOS_SENTENCIA_VALIDOS.includes(tipo)) {
      res.status(400).json({ error: `Parámetro tipo inválido (usar: ${TIPOS_SENTENCIA_VALIDOS.join("|")})` });
      return null;
    }
    params.push(tipo);
    clausulas.push(`s.tipo = $${params.length}`);
  }
  return clausulas;
}

/**
 * Perillas y helpers de búsqueda compartidos por crearHandlerBuscarLeyes
 * (buscar-leyes.ts, Etapa 3 del refactor) y crearHandlerBuscarArticulos
 * (todavía en server.ts, Etapa 4 pendiente): MUDANZA pura desde server.ts,
 * sin cambios de comportamiento — incluye la caché de `haySemantica`, que
 * tiene que seguir siendo la MISMA instancia para los dos endpoints (antes
 * de la mudanza ya la compartían al vivir en el mismo archivo).
 */

/**
 * Tamaño de la ventana de ranking FTS: cuántos artículos (top por ts_rank)
 * entran al pool que luego se fusiona y se PAGINA. Es el tope real de
 * resultados navegables de la rama FTS — la espina dorsal del buscador.
 * Subirlo permite paginar más profundo a costa de un ORDER BY más grande.
 * Configurable por env (BUSCAR_CANDIDATOS_FTS).
 */
export const CANDIDATOS_FTS = intEnv("BUSCAR_CANDIDATOS_FTS", 200);
/**
 * Candidatos de la rama semántica: es un COMPLEMENTO de los resultados de
 * arriba (no la espina dorsal), y traer muchos de HNSW es caro y de baja
 * calidad bajo el umbral de similitud, así que se mantiene acotado.
 */
export const CANDIDATOS_SEMANTICA = intEnv("BUSCAR_CANDIDATOS_SEMANTICA", 50);
/** Constante k de Reciprocal Rank Fusion (valor estándar). */
export const RRF_K = intEnv("BUSCAR_RRF_K", 60);
/**
 * Piso de similitud coseno para que un artículo entre al pool semántico.
 * Ojo: e5-small comprime las similitudes (~0.85-0.88 para casi todo lo
 * laboral, relevante o no), así que esto solo descarta candidatos
 * realmente lejanos — no separa fino. La separación fina la hace
 * PESO_RAMA_SEMANTICA.
 */
export const UMBRAL_SIM_SEMANTICA = floatEnv("BUSCAR_UMBRAL_SIM_SEMANTICA", 0.85);

/** Umbral de similitud trigram para aceptar una corrección de typo. */
const UMBRAL_SIMILITUD = 0.3;

/**
 * Corrector de typos con pg_trgm: para cada token que NO existe en
 * busqueda_vocabulario (palabras reales del corpus, sin tildes),
 * busca la palabra más parecida por trigramas. Los que sí existen
 * no se tocan (cascada: exacto gana siempre).
 */
export const corregirTypos: CorrectorTypos = async tokens => {
  const res = await pool.query<{ tok: string; sugerencia: string | null }>(
    `
    SELECT t.tok,
           (SELECT v.palabra
            FROM busqueda_vocabulario v
            WHERE v.palabra % t.tok
              AND similarity(v.palabra, t.tok) >= $2
            ORDER BY (dmetaphone(v.palabra) = dmetaphone(t.tok)) DESC,
                     levenshtein(v.palabra, t.tok),
                     similarity(v.palabra, t.tok) DESC,
                     abs(length(v.palabra) - length(t.tok)),
                     v.palabra
            LIMIT 1) AS sugerencia
    FROM unnest($1::text[]) AS t(tok)
    WHERE NOT EXISTS (SELECT 1 FROM busqueda_vocabulario v2 WHERE v2.palabra = t.tok)
    `,
    [tokens, UMBRAL_SIMILITUD]
  );

  const sugerencias: Record<string, string> = {};
  for (const fila of res.rows) {
    if (fila.sugerencia) sugerencias[fila.tok] = fila.sugerencia;
  }
  return sugerencias;
};

/**
 * ¿Hay búsqueda semántica operativa? (pgvector instalado + al menos
 * un embedding calculado). Cacheado 60s para no consultar por request.
 */
let semanticaCache: { valor: boolean; hasta: number } = { valor: false, hasta: 0 };
export async function haySemantica(): Promise<boolean> {
  if (Date.now() < semanticaCache.hasta) return semanticaCache.valor;
  let valor = false;
  try {
    valor =
      (await semanticaDisponible()) &&
      (await pool.query("SELECT 1 FROM leyes_articulos WHERE embedding IS NOT NULL LIMIT 1")).rows.length > 0;
  } catch {
    valor = false;
  }
  semanticaCache = { valor, hasta: Date.now() + 60_000 };
  return valor;
}

/**
 * Reescribe q uniendo sus términos con OR, para el fallback cuando
 * la búsqueda AND (websearch_to_tsquery exige todos los términos)
 * devuelve 0 resultados. Las frases entre comillas se preservan.
 * Ej: 'plazo para reclamar despido' -> 'plazo or reclamar or despido'
 */
function reescribirComoOr(q: string): string | null {
  const terminos = (q.match(/"[^"]+"|\S+/g) ?? [])
    .filter(t => !/^(or|-)/i.test(t));
  if (terminos.length < 2) return null;
  return terminos.join(" or ");
}

/**
 * Plan de tsquery para una query interpretada: qué función de
 * Postgres usar y con qué texto (y la variante OR del fallback).
 * fn null = la query quedó sin texto conceptual (solo filtros).
 */
export function planificarTsquery(interp: QueryInterpretada): {
  fn: "to_tsquery" | "websearch_to_tsquery" | null;
  texto: string | null;
  textoOr: string | null;
} {
  if (interp.usarWebsearch) {
    return {
      fn: "websearch_to_tsquery",
      texto: interp.textoConceptual,
      textoOr: reescribirComoOr(interp.textoConceptual),
    };
  }
  if (interp.tsquery) {
    return { fn: "to_tsquery", texto: interp.tsquery, textoOr: interp.tsqueryOr };
  }
  return { fn: null, texto: null, textoOr: null };
}

/**
 * Título de la norma a la que un apodo de código acotó la búsqueda (ver
 * `acotoBusqueda` en metaBusqueda), para que el frontend arme el cartel
 * "estás buscando dentro del Código X". Consulta extra, nunca debe romper
 * la búsqueda: si falla o no encuentra nada, se degrada a null con un
 * warning — mismo criterio defensivo que el resto del archivo para datos
 * "extra" (ver buscarFactoresAprobados, contarPorTipo, etc.).
 */
async function tituloDeNorma(fuenteId: string): Promise<string | null> {
  try {
    const res = await pool.query<{ titulo: string | null }>(`SELECT titulo FROM leyes WHERE fuente_id = $1`, [
      fuenteId,
    ]);
    return res.rows[0]?.titulo ?? null;
  } catch (e) {
    console.warn(`⚠ No se pudo resolver el título de ${fuenteId} para filtros.titulo_norma: ${(e as Error).message}`);
    return null;
  }
}

/**
 * Campos de transparencia que acompañan toda respuesta de búsqueda.
 *
 * `acotoBusqueda`: true SOLO cuando la búsqueda quedó REALMENTE acotada
 * (filtrada) a una norma por un apodo de código pelado — hoy eso pasa
 * únicamente en /api/buscar/articulos con interp.soloAlias (ver el
 * comentario largo de soloAlias en busqueda.ts: ahí construirFiltrosArticulos
 * filtra por fuente_id). En /api/buscar/leyes el mismo alias PROMUEVE la
 * norma al primer puesto del ORDER BY en vez de acotar — no es lo mismo, así
 * que ese endpoint (y /api/buscar/sentencias, que ni siquiera tiene el
 * concepto) siempre llaman con acotoBusqueda=false y filtros.fuente_id/
 * titulo_norma viajan null. Aditivo a propósito (fuente_id/titulo_norma/
 * texto_conceptual son campos nuevos): el backend se despliega antes que el
 * frontend, y un frontend viejo que no los conoce tiene que seguir andando
 * igual con el resto del envelope intacto.
 */
export async function metaBusqueda(
  q: string,
  interp: QueryInterpretada,
  modo: "and" | "or" | "filtros" | "sin_comillas" | "citas",
  fraseExacta: boolean,
  tipo?: TipoNorma,
  acotoBusqueda = false
) {
  const fuenteId = acotoBusqueda ? interp.fuenteIdPromovido : null;
  return {
    q,
    modo,
    frase_exacta: fraseExacta,
    filtros: {
      numero_ley: interp.numeroLey,
      numero_articulo: interp.numeroArticulo,
      numero_decreto: interp.numeroDecreto,
      anio_decreto: interp.anioDecreto,
      solo_constitucion: interp.soloConstitucion,
      fecha_desde: interp.fechaDesde,
      fecha_hasta: interp.fechaHasta,
      tipo: tipo ?? null,
      fuente_id: fuenteId,
      titulo_norma: fuenteId ? await tituloDeNorma(fuenteId) : null,
      // Cuando la query ERA solo el apodo, no hay texto residual: se informa
      // vacío aunque `interp.textoConceptual` lo conserve. El texto se
      // conserva a propósito (lo necesita la promoción de /buscar/leyes,
      // que si no se quedaría sin FTS), pero como residuo es engañoso —
      // el frontend ofrecería «Buscar "codigo civil" en todas las normas»,
      // y esa búsqueda vuelve a disparar el mismo alias: un callejón sin
      // salida. Sin residuo, el frontend no ofrece la salida y hace bien:
      // no hay nada más que buscar.
      texto_conceptual: interp.soloAlias ? "" : interp.textoConceptual,
    },
    sinonimos: interp.sinonimosAplicados,
    correcciones: interp.correcciones,
    // Reformulación sugerida ("probá con: …"), o null. Va en el envelope
    // compartido para que los tres endpoints de búsqueda la expongan igual.
    sugerencia: interp.sugerencia,
  };
}
