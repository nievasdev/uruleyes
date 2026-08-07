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
import { pool } from "./db";
import { normalizarParaFeedback, type TipoNorma } from "./busqueda";
import type { EventoValidado } from "./eventos";
import { vectorALiteral } from "./embeddings";
import { factorBoost } from "./ranking";
import { crearLimitador } from "./middleware";

const MAX_PAGE_SIZE = 100;
const DEFAULT_PAGE_SIZE = 20;

/** parseInt de una variable de entorno con guardia de NaN (cae al default). */
export function intEnv(nombre: string, def: number): number {
  const v = parseInt(process.env[nombre] ?? "", 10);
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
const CACHE_LEY_MAX = 2000;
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
 * Etapa 2 del refactor (ver PLAN-REFACTOR-BACKEND.md, regla 4): vive acá y no
 * en feedback.ts porque feedback.ts NO la usa (calcula su propio embedding al
 * votar) — la comparten crearHandlerBuscarLeyes/crearHandlerBuscarArticulos,
 * que quedan en server.ts por ahora.
 */
export async function buscarFactoresAprobados(
  qOriginal: string,
  usarSemantica: boolean,
  obtenerVecConsulta: () => Promise<number[]>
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
      const vec = await obtenerVecConsulta();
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
