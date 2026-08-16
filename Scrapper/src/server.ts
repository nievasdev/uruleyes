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
import * as crypto from "node:crypto";
import { pool } from "./db";
import { ejecutarMigraciones } from "./migrations";
import { recargarSinonimosSeguro } from "./sinonimos-db";
import { recargarAliasLeyesSeguro } from "./alias-leyes-db";
import { recargarSugerenciasSeguro } from "./sugerencias-db";
import { buscarDestacado } from "./destacados-db";
import {
  interpretarQuery,
  QueryInterpretada,
  CorrectorTypos,
  normalizarParaFeedback,
  tieneIdentificador,
  type TipoNorma,
  type FnTsquery,
} from "./busqueda";
import { embeberConsulta, vectorALiteral, semanticaDisponible, precalentarConsultas, estadoPool } from "./embeddings";
import { fusionarRRF, factorBoost } from "./ranking";
import { cascadaArticulos, construirFiltrosArticulos, totalCoincidenciasCascada } from "./articulos-matching";
import {
  cascadaLeyes,
  construirFiltrosLeyes,
  totalCoincidenciasCascadaLeyes,
  type ResultadoCascadaLeyes,
} from "./leyes-matching";
import { crearLimitador, crearRateLimitPorIp, cacheBusquedaMw, crearVerificadorSecretCliente } from "./middleware";
import { crearLimitadorCooldown } from "./rate-limit";
import { routerAdmin } from "./admin";
import { validarEvento, type EventoValidado } from "./eventos";
import { tituloPromovible } from "./titulo-matching";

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

const MAX_PAGE_SIZE = 100;
const DEFAULT_PAGE_SIZE = 20;

/** parseInt de una variable de entorno con guardia de NaN (cae al default). */
function intEnv(nombre: string, def: number): number {
  const v = parseInt(process.env[nombre] ?? "", 10);
  return Number.isFinite(v) ? v : def;
}

/** Igual que intEnv pero para perillas fraccionarias (umbrales, pesos). */
function floatEnv(nombre: string, def: number): number {
  const v = parseFloat(process.env[nombre] ?? "");
  return Number.isFinite(v) ? v : def;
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
const CACHE_LEY_TTL_MS = parseInt(process.env.CACHE_LEY_TTL_MS ?? "300000", 10); // 5 min
const cacheLey = new Map<string, { hasta: number; valor: unknown }>();

function leyCacheGet(fuenteId: string): unknown | undefined {
  const e = cacheLey.get(fuenteId);
  if (!e) return undefined;
  if (Date.now() > e.hasta) { cacheLey.delete(fuenteId); return undefined; }
  cacheLey.delete(fuenteId); cacheLey.set(fuenteId, e); // MRU
  return e.valor;
}

function leyCacheSet(fuenteId: string, valor: unknown): void {
  cacheLey.set(fuenteId, { hasta: Date.now() + CACHE_LEY_TTL_MS, valor });
  if (cacheLey.size > CACHE_LEY_MAX) {
    cacheLey.delete(cacheLey.keys().next().value as string);
  }
}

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
 * Back-pressure para el detalle de ley (`/api/leyes/:id`): es la otra ruta
 * de alto volumen del frontend y la única que, sin tope, inundaba el pool de
 * Postgres bajo sobrecarga (ver docs/prueba-carga.md). Funciona out-of-the-box
 * con un default razonable; `MAX_INFLIGHT_LEY` solo si se quiere afinar.
 */
const MAX_INFLIGHT_LEY = parseInt(process.env.MAX_INFLIGHT_LEY ?? "200", 10);
const limitarLey = crearLimitador(MAX_INFLIGHT_LEY);

/** Sirve el detalle de ley cacheado ANTES del limitador (un hit no gasta cupo). */
function servirLeyCacheada(req: express.Request, res: express.Response, next: express.NextFunction) {
  const cacheado = leyCacheGet(String(req.params.fuenteId));
  if (cacheado !== undefined) {
    res.set("Cache-Control", `public, max-age=${Math.floor(CACHE_LEY_TTL_MS / 1000)}`);
    res.set("X-Cache", "HIT");
    res.json(cacheado);
    return;
  }
  next();
}

function parsePaginacion(query: express.Request["query"]): { page: number; pageSize: number } {
  const page = Math.max(1, parseInt(String(query.page ?? "1"), 10) || 1);
  const pageSizeRaw = parseInt(String(query.pageSize ?? DEFAULT_PAGE_SIZE), 10) || DEFAULT_PAGE_SIZE;
  const pageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, pageSizeRaw));
  return { page, pageSize };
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
function ipReal(req: express.Request): string {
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
function registrarBusqueda(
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
function registrarEvento(req: express.Request, evento: EventoValidado): void {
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

app.get("/health", (_req, res) => {
  // no-store: que Cloudflare (u otro proxy) jamás cachee el healthcheck —
  // un edge cacheado respondería 200 aunque el tunnel/origin esté caído.
  res.set("Cache-Control", "no-store");
  res.json({ ok: true });
});

/**
 * Beacon de analítica de navegación post-búsqueda (frontend: fetch keepalive
 * al clickear un resultado y al salir del detalle de una norma). Nombre
 * neutro a propósito ("eventos", no "metricas"/"analytics") para no caer en
 * listas de adblockers. Queda detrás del client secret (no es /health ni
 * /api/admin) y con su propio rate limit. La validación es síncrona y el
 * INSERT fire-and-forget corre DESPUÉS del 204: una DB lenta o caída jamás
 * afecta al cliente (al beacon ni le importa la respuesta).
 */
const MAX_EVENTOS_POR_MINUTO = 30;
app.use("/api/eventos", crearRateLimitPorIp(MAX_EVENTOS_POR_MINUTO, 60_000));
app.post("/api/eventos", (req, res) => {
  const r = validarEvento(req.body);
  if (!r.ok) {
    res.status(400).json({ error: r.error });
    return;
  }
  res.status(204).end();
  registrarEvento(req, r.evento);
});

/**
 * Endpoints de administración interna (panel interno, no públicos):
 * lectura + agregados de busquedas_log, protegidos por X-Admin-Key
 * (ver src/admin.ts). Módulo aparte porque este archivo ya es grande.
 */
app.use("/api/admin", routerAdmin);

/**
 * Lista paginada de raw_parlamento_leyes_promulgadas, ordenada
 * por año descendente y luego por id descendente (más reciente
 * primero). No transforma el payload: lo devuelve tal cual.
 */
app.get("/api/raw/parlamento-leyes-promulgadas", async (req, res) => {
  const { page, pageSize } = parsePaginacion(req.query);
  const offset = (page - 1) * pageSize;

  const [filasRes, totalRes] = await Promise.all([
    pool.query(
      `SELECT id, fuente_id, año_consultado, fecha_scraping, payload
       FROM raw_parlamento_leyes_promulgadas
       ORDER BY año_consultado DESC, id DESC
       LIMIT $1 OFFSET $2`,
      [pageSize, offset]
    ),
    pool.query(`SELECT count(*)::int AS total FROM raw_parlamento_leyes_promulgadas`),
  ]);

  const total = totalRes.rows[0].total as number;

  res.json({
    data: filasRes.rows,
    page,
    pageSize,
    total,
    totalPages: Math.max(1, Math.ceil(total / pageSize)),
  });
});

/**
 * Lista paginada de raw_impo_textos_leyes SIN el campo html
 * (puede pesar decenas de KB por fila): devuelve metadata y el
 * largo del html. El texto completo se pide por fuente_id.
 */
app.get("/api/raw/impo-textos-leyes", async (req, res) => {
  const { page, pageSize } = parsePaginacion(req.query);
  const offset = (page - 1) * pageSize;

  const [filasRes, totalRes] = await Promise.all([
    pool.query(
      `SELECT id, fuente_id, url, estado, error_msg, fecha_scraping,
              length(html) AS html_length
       FROM raw_impo_textos_leyes
       ORDER BY id DESC
       LIMIT $1 OFFSET $2`,
      [pageSize, offset]
    ),
    pool.query(`SELECT count(*)::int AS total FROM raw_impo_textos_leyes`),
  ]);

  const total = totalRes.rows[0].total as number;

  res.json({
    data: filasRes.rows,
    page,
    pageSize,
    total,
    totalPages: Math.max(1, Math.ceil(total / pageSize)),
  });
});

/**
 * Texto completo (HTML crudo de IMPO) de una ley, por fuente_id
 * (ej. parlamento-ley-20460). 404 si no fue scrapeado todavía.
 */
app.get("/api/raw/impo-textos-leyes/:fuenteId", async (req, res) => {
  const filaRes = await pool.query(
    `SELECT id, fuente_id, url, estado, html, error_msg, fecha_scraping
     FROM raw_impo_textos_leyes
     WHERE fuente_id = $1`,
    [req.params.fuenteId]
  );

  if (filaRes.rows.length === 0) {
    res.status(404).json({ error: "No hay texto scrapeado para ese fuente_id" });
    return;
  }

  res.json(filaRes.rows[0]);
});

/**
 * Lista paginada de la tabla normalizada `leyes`, SIN texto_completo
 * (se pide por fuente_id). Más reciente primero.
 */
app.get("/api/leyes", async (req, res) => {
  const { page, pageSize } = parsePaginacion(req.query);
  const offset = (page - 1) * pageSize;

  const [filasRes, totalRes] = await Promise.all([
    pool.query(
      `SELECT id, fuente_id, numero_ley, tipo_norma, anio_norma, titulo, resumen, temas,
              fecha_promulgacion, fecha_publicacion, firmantes, acceso, vigencia,
              derogada_por, fecha_normalizacion,
              length(texto_completo) AS texto_length
       FROM leyes
       ORDER BY numero_ley DESC NULLS LAST
       LIMIT $1 OFFSET $2`,
      [pageSize, offset]
    ),
    pool.query(`SELECT count(*)::int AS total FROM leyes`),
  ]);

  const total = totalRes.rows[0].total as number;

  res.json({
    data: filasRes.rows,
    page,
    pageSize,
    total,
    totalPages: Math.max(1, Math.ceil(total / pageSize)),
  });
});

/**
 * Una ley completa: metadata + texto_completo + sus artículos.
 * 404 si no existe en la tabla normalizada.
 */
app.get("/api/leyes/:fuenteId", servirLeyCacheada, limitarLey, async (req, res) => {
  const fuenteId = String(req.params.fuenteId);
  const [leyRes, artsRes] = await Promise.all([
    pool.query(
      `SELECT id, fuente_id, numero_ley, tipo_norma, anio_norma, titulo, resumen, temas,
              fecha_promulgacion, fecha_publicacion, firmantes, acceso, vigencia,
              derogada_por, texto_completo, fecha_normalizacion
       FROM leyes WHERE fuente_id = $1`,
      [fuenteId]
    ),
    pool.query(
      `SELECT ordinal, numero, texto, notas, origen_texto, derogado_por
       FROM leyes_articulos WHERE fuente_id = $1 ORDER BY ordinal`,
      [fuenteId]
    ),
  ]);

  if (leyRes.rows.length === 0) {
    res.status(404).json({ error: "No existe esa ley en la tabla normalizada" });
    return;
  }

  const cuerpo = { ...leyRes.rows[0], articulos: artsRes.rows };
  leyCacheSet(fuenteId, cuerpo);
  res.set("Cache-Control", `public, max-age=${Math.floor(CACHE_LEY_TTL_MS / 1000)}`);
  res.set("X-Cache", "MISS");
  res.json(cuerpo);
});

/** Valida y devuelve el término de búsqueda, o responde 400 y devuelve null. */
function parseQ(req: express.Request, res: express.Response): string | null {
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
function parseTipo(req: express.Request, res: express.Response): TipoNorma | undefined | false {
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
 * Normaliza la query del usuario para compararla contra el título completo
 * ya limpiado por `tituloPromovible` (titulo-matching.ts): minúsculas, sin
 * tildes, sin puntuación, espacios colapsados. No reusa el
 * prefijo "ley (general) de " porque eso es limpieza de TÍTULO, no de query
 * de usuario (nadie busca "ley de X" esperando que se le saque el prefijo).
 */
function normalizarQueryParaTitulo(q: string): string {
  return q
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Tamaño de la ventana de ranking FTS: cuántos artículos (top por ts_rank)
 * entran al pool que luego se fusiona y se PAGINA. Es el tope real de
 * resultados navegables de la rama FTS — la espina dorsal del buscador.
 * Subirlo permite paginar más profundo a costa de un ORDER BY más grande.
 * Configurable por env (BUSCAR_CANDIDATOS_FTS).
 */
const CANDIDATOS_FTS = intEnv("BUSCAR_CANDIDATOS_FTS", 200);
/**
 * Candidatos de la rama semántica: es un COMPLEMENTO de los resultados de
 * arriba (no la espina dorsal), y traer muchos de HNSW es caro y de baja
 * calidad bajo el umbral de similitud, así que se mantiene acotado.
 */
const CANDIDATOS_SEMANTICA = intEnv("BUSCAR_CANDIDATOS_SEMANTICA", 50);
/** Constante k de Reciprocal Rank Fusion (valor estándar). */
const RRF_K = intEnv("BUSCAR_RRF_K", 60);
/**
 * Piso de similitud coseno para que un artículo entre al pool semántico.
 * Ojo: e5-small comprime las similitudes (~0.85-0.88 para casi todo lo
 * laboral, relevante o no), así que esto solo descarta candidatos
 * realmente lejanos — no separa fino. La separación fina la hace
 * PESO_RAMA_SEMANTICA.
 */
const UMBRAL_SIM_SEMANTICA = floatEnv("BUSCAR_UMBRAL_SIM_SEMANTICA", 0.85);
/**
 * Peso de la rama semántica en el RRF (la FTS pesa 1). Con 0.5, un hit
 * solo-semántico rankea como un hit FTS de posición ~2x: la semántica
 * complementa a la búsqueda por palabras, no compite de igual a igual
 * — reduce el ruido de candidatos cercanos-en-coseno pero irrelevantes
 * (presupuestos, rendiciones de cuentas con vocabulario laboral).
 */
const PESO_RAMA_SEMANTICA = floatEnv("BUSCAR_PESO_RAMA_SEMANTICA", 0.5);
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
 * Factor que multiplica el score de una norma derogada en las búsquedas
 * CONCEPTUALES (leyes y artículos): las hunde por debajo de las vigentes
 * comparables sin excluirlas ni mandarlas ciegamente al fondo — una
 * derogada muy relevante sigue apareciendo (el chip "Derogada" de la UI
 * avisa). No aplica al modo 'filtros' (búsqueda por número o solo fechas):
 * quien pide una norma concreta la quiere aunque esté derogada.
 */
// Misma magnitud usada como PENALIZACION_DEROGADO_VENTANA en
// articulos-matching.ts (no se comparte la constante para evitar un ciclo
// de import entre ese módulo y este) — si esta cambia, actualizar también ahí.
const PENALIZACION_DEROGADA = 0.5;

/**
 * Boost por feedback de relevancia MODERADO (ver docs/decisiones-busqueda.md):
 * espejo de PENALIZACION_DEROGADA pero en la dirección contraria, y solo para
 * propuestas con estado='aprobada' (aprobadas a mano desde el panel interno,
 * /api/admin/feedback en admin.ts — el voto de un usuario solo crea/engorda
 * una propuesta 'pendiente', nunca boostea por sí solo). UMBRAL_SIM_FEEDBACK
 * usa el mismo piso alto (0.92, más exigente que UMBRAL_SIM_SEMANTICA=0.85)
 * porque acá el fallback es "match exacto de q_normalizada" — la rama
 * semántica solo entra si no hubo exacto, y necesita más certeza para no
 * promover una norma por una query apenas parecida. El factor de boost en sí
 * (techo logarítmico + escala calibrada para poco tráfico) vive en
 * `factorBoost()` (ranking.ts, el hogar de la lógica pura de ranking).
 */
const UMBRAL_SIM_FEEDBACK = 0.92;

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
 * Mapa fuente_id → factor de boost para propuestas de feedback APROBADAS
 * cuya q_normalizada matchea la query actual (exacto primero; si no hay
 * ninguno y hay embeddings operativos, cae a similitud coseno del embedding
 * de la query >= UMBRAL_SIM_FEEDBACK). Reusado por /api/buscar/leyes y
 * /api/buscar/articulos — cada handler decide cómo mapear fuente_id a su
 * propia unidad de resultado (norma completa vs. artículos candidatos).
 * Nunca rompe la búsqueda: cualquier error se atrapa y degrada a "sin boost".
 *
 * `obtenerVecClave` DEBE devolver el embedding de la CLAVE NORMALIZADA
 * (`normalizarParaFeedback(q)`), no el del texto conceptual: `q_embedding` se
 * guarda sobre la clave (ver POST /api/feedback), así que comparar contra el
 * texto crudo mide dos representaciones distintas y la rama semántica no
 * dispara nunca. Estuvo así desde que se agregó y no se notaba porque el
 * fallback es silencioso: sin match exacto, simplemente no hay boost.
 *
 * Medido contra la réplica de producción, ancla "recibo de sueldo": entre
 * claves normalizadas las paráfrasis útiles dan 0.9208-0.9547 y los controles
 * 0.8350-0.8678; entre textos crudos las mismas paráfrasis caen a 0.8693-0.8920
 * y quedan MEZCLADAS con los controles (0.8797) — el relleno funcional ("mi
 * jefe no me quiere dar…") domina el vector. Por eso la clave normalizada es
 * la representación correcta a los dos lados, y por eso vale la inferencia
 * extra que cuesta (el vector de la búsqueda semántica no sirve acá).
 */
async function buscarFactoresAprobados(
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

/**
 * ¿Hay búsqueda semántica operativa? (pgvector instalado + al menos
 * un embedding calculado). Cacheado 60s para no consultar por request.
 */
let semanticaCache: { valor: boolean; hasta: number } = { valor: false, hasta: 0 };
async function haySemantica(): Promise<boolean> {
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

/** Umbral de similitud trigram para aceptar una corrección de typo. */
const UMBRAL_SIMILITUD = 0.3;

/**
 * Corrector de typos con pg_trgm: para cada token que NO existe en
 * busqueda_vocabulario (palabras reales del corpus, sin tildes),
 * busca la palabra más parecida por trigramas. Los que sí existen
 * no se tocan (cascada: exacto gana siempre).
 */
const corregirTypos: CorrectorTypos = async tokens => {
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
 * Plan de tsquery para una query interpretada: qué función de
 * Postgres usar y con qué texto (y la variante OR del fallback).
 * fn null = la query quedó sin texto conceptual (solo filtros).
 */
function planificarTsquery(interp: QueryInterpretada): {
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
async function metaBusqueda(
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
function crearHandlerBuscarLeyes(registrarLog: boolean) {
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
   * Vector de la CLAVE NORMALIZADA de la consulta, memoizado aparte del de la
   * búsqueda (que embebe `interp.textoConceptual`). Lo usa el destacado, y la
   * diferencia no es cosmética: `destacados.q_embedding` se calcula sobre la
   * clave normalizada, así que comparar contra el texto conceptual mide dos
   * representaciones distintas y la similitud se desploma.
   *
   * Medido sobre la réplica de producción con el ancla "recibo de sueldo"
   * (coseno entre claves normalizadas):
   *
   *   obligación de entregar recibo de sueldo ....... 0.9547
   *   el patrón no me da recibo de sueldo ........... 0.9424
   *   no me entregan los recibos .................... 0.9274
   *   mi jefe no me quiere dar los recibos .......... 0.9208
   *   comprobante de pago de salario ................ 0.8942
   *   despido indirecto (control) ................... 0.8678
   *   arrendamiento rural (control) ................. 0.8350
   *
   * Con la comparación cruzada (clave ↔ texto crudo) NINGUNA de esas
   * paráfrasis llegaba al umbral: la feature parecía andar en los tests
   * —donde el mock devuelve un vector fijo— y no disparaba nunca en real.
   *
   * Lo usan el boost de feedback y el destacado, que guardan su embedding
   * sobre la misma clave. VA ANTES de la primera llamada a
   * buscarFactoresAprobados: `let vecClave` está en zona muerta temporal
   * hasta que se ejecuta su línea, y el ReferenceError caería dentro del
   * try/catch de esa función, degradando a "sin boost" en silencio.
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

  // ts_headline re-tokeniza el texto que recibe: sobre el texto_completo
  // entero de leyes grandes (cientos de KB) cuesta ~300-450ms/query y
  // hundía /api/buscar/leyes bajo carga (ver docs/prueba-carga.md). Lo
  // acotamos a un prefijo: ~20× más rápido (≈15-20ms) y el fragmento sigue
  // siendo útil para casi todas las leyes (las grandes pierden el resaltado
  // solo si el término aparece muy profundo; el título pesa A).
  const HEADLINE_MAX_CHARS = 8000;

  /**
   * Tope del texto de artículo que entra al ts_headline. El fragmento sale
   * del artículo que matchea (no del prefijo de la ley), pero hay artículos
   * patológicos —anexos enteros tragados como un solo artículo; el peor
   * medido es el art. 5 de la ley 15684, con 718.633 chars— que por sí solos
   * cuestan ~85ms de headline. Con el tope, la mediana de una página de 20
   * baja de 30ms a 15ms y el resaltado sube de 6/20 a 17/20 (medido sobre
   * el corpus real, ver el PR).
   */
  const ARTICULO_MAX_CHARS = 8000;

  /**
   * Techo de candidatos a artículo que se evalúan contra el filtro de
   * prefijo (`ARTICULO_MAX_CHARS`) antes de degradar al texto de la ley.
   * Tokenizar hasta 8000 chars por candidato con `to_tsvector` es caro, y
   * una ley grande puede tener cientos de artículos que matchean — sin
   * este tope se pagaría ese costo sobre todos ellos. Si ninguno de los
   * `CANDIDATOS_ARTICULO` primeros pasa el filtro, el COALESCE degrada al
   * prefijo de la ley, que es el comportamiento previo al fix.
   */
  const CANDIDATOS_ARTICULO = 10;

  /** Detalle + headline de un conjunto de ids de `leyes`, en el orden dado. */
  async function detallesLeyes(ids: number[], textoTsquery: string | null) {
    if (ids.length === 0) return [];
    const params: unknown[] = [ids];
    let columnas = `NULL::float AS rank, left(coalesce(l.texto_completo, l.titulo, ''), 300) AS fragmento, NULL::text AS articulo`;
    let lateral = "";
    if (textoTsquery && plan.fn) {
      params.push(textoTsquery);
      const expr = `${plan.fn}('spanish_unaccent', $2)`;
      const opciones = `'MaxWords=35, MinWords=15, MaxFragments=2, FragmentDelimiter= … '`;

      // Cuando el usuario NOMBRÓ la norma (título completo, no un tema), el
      // fragmento debe salir del PREFIJO de la ley (los primeros
      // HEADLINE_MAX_CHARS de texto_completo), no de un artículo cualquiera
      // que matchee por texto — buscando "codigo civil" no tiene sentido
      // mostrar el art. 187 (medidas provisionales de divorcio) como si
      // fuera lo que define al código. Dentro de ese prefijo, `ts_headline`
      // resalta donde caigan los términos de la query — no necesariamente el
      // arranque textual: sobre el Código Civil real, q="codigo civil"
      // resalta los arts. 21/23/24, no el Artículo 1. El resto de las
      // normas (la mayoría: coincidencias por tema/concepto) sigue mostrando
      // el artículo que matchea, que es mejor ahí. El discriminante es
      // `tituloPromovible`: igualdad EXACTA del título completo normalizado
      // contra la query — nunca `.includes()`, porque eso promovería por
      // coincidencia parcial (ver titulo-matching.ts para los casos reales,
      // medidos, que tumbaron esa variante).
      const qNorm = normalizarQueryParaTitulo(q as string);
      let idsPromoviblesArranque: number[] = [];
      if (qNorm) {
        const rTitulos = await pool.query<{ id: number; titulo: string | null }>(
          `SELECT id, titulo FROM leyes WHERE id = ANY($1::int[])`,
          [ids]
        );
        idsPromoviblesArranque = rTitulos.rows
          .filter(f => tituloPromovible(f.titulo ?? "", qNorm))
          .map(f => f.id);
      }
      params.push(idsPromoviblesArranque);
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
                    ts_headline('spanish_unaccent', left(coalesce(l.texto_completo, l.titulo, ''), ${HEADLINE_MAX_CHARS}), ${expr}, ${opciones})
                  ) AS fragmento,
                  art.numero AS articulo`;
      lateral = `LEFT JOIN LATERAL (
                   SELECT c.numero, c.texto
                   FROM (
                     SELECT a.numero, a.texto, a.ordinal,
                            ts_rank(a.tsv, ${expr})
                            * CASE WHEN a.derogado_por IS NOT NULL THEN ${PENALIZACION_DEROGADA} ELSE 1 END AS rank_art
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
    const r = await pool.query(
      `SELECT l.id, l.fuente_id, l.numero_ley, l.tipo_norma, l.anio_norma, l.titulo, l.resumen,
              l.temas, l.fecha_promulgacion, l.fecha_publicacion, l.acceso, l.vigencia,
              l.derogada_por, ${columnas}
       FROM leyes l
       ${lateral}
       WHERE l.id = ANY($1::int[])
       ORDER BY array_position($1::int[], l.id)`,
      params
    );
    return r.rows;
  }

  /** Ids de `leyes` derogadas dentro de un conjunto de candidatos, para penalizar su score en la fusión. */
  async function idsDerogadosLeyes(ids: number[]): Promise<Set<number>> {
    if (ids.length === 0) return new Set();
    const r = await pool.query<{ id: number }>(
      `SELECT l.id FROM leyes l WHERE l.id = ANY($1::int[]) AND l.vigencia = 'derogada'`,
      [ids]
    );
    return new Set(r.rows.map(f => f.id));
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
    const penalizados = await idsDerogadosLeyes(candidatos);
    const promovidos = await promovidosLeyes(candidatos);

    const { ordenados, origen } = fusionarRRF(ftsIds, semIds, {
      k: RRF_K,
      pesoSemantica: PESO_RAMA_SEMANTICA_LEYES,
      penalizados,
      factorPenalizacion: PENALIZACION_DEROGADA,
      promovidos,
    });

    // Alias de fuente_id (los códigos, ver la tabla alias_leyes / migrations.ts): la
    // norma aliaseada va al primer puesto, DESPUÉS de la fusión RRF y ANTES
    // de paginar. Un factor multiplicativo no alcanzaría: los scores RRF de
    // los primeros puestos están pegados, igual que pasaba con ts_rank. Y se
    // INSERTA aunque no haya salido de ninguna de las dos ramas (era el caso
    // original: "codigo civil" no traía el Código Civil), porque un alias es
    // una afirmación explícita de qué norma quiere el usuario — si dependiera
    // de que el FTS igual la encuentre, no resolvería nada.
    const idPromovido = await idPromovidoLeyes();
    let insertado = false;
    if (idPromovido !== null) {
      const yaEstaba = ordenados.indexOf(idPromovido);
      if (yaEstaba >= 0) ordenados.splice(yaEstaba, 1);
      else insertado = true;
      ordenados.unshift(idPromovido);
    }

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
    const filas = (await detallesLeyes(pagina, textoUsado)).map(f => ({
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

  /**
   * Vector de la CLAVE NORMALIZADA, memoizado aparte del de la búsqueda: lo
   * usa el boost de feedback, cuyo q_embedding se guarda sobre la clave (ver
   * buscarFactoresAprobados). Se calcula con la `q` ORIGINAL, la misma con la
   * que se buscan las propuestas aprobadas.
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
    const penalizados = await idsPenalizables(candidatos);
    // `q` ya pasó la guardia de null en el handler (parseQ), pero TS no
    // propaga ese estrechamiento dentro de esta closure — el ?? "" es inerte.
    const promovidos = await buscarPromovidos(q ?? "", candidatos);

    // Fusión RRF de ambas ramas → lista completa ordenada por relevancia.
    const { ordenados, origen } = fusionarRRF(ftsIds, semIds, {
      k: RRF_K,
      pesoSemantica: PESO_RAMA_SEMANTICA,
      penalizados,
      factorPenalizacion: PENALIZACION_DEROGADA,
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

const limitarSentencia = crearLimitador(MAX_INFLIGHT_LEY);

/** Columnas de listado de sentencias: nunca el texto entero (2k-30k chars). */
const CAMPOS_SENTENCIA_LISTA = `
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
 */
function filtrosSentencias(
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

/** Listado paginado de sentencias normalizadas, más reciente primero. */
app.get("/api/sentencias", async (req, res) => {
  const { page, pageSize } = parsePaginacion(req.query);
  try {
    const params: unknown[] = [];
    const clausulas = filtrosSentencias(req, res, params);
    if (clausulas === null) return;
    if (req.query.anio !== undefined) {
      const anio = parseInt(String(req.query.anio), 10);
      if (!Number.isInteger(anio)) {
        res.status(400).json({ error: "Parámetro anio inválido" });
        return;
      }
      params.push(anio);
      clausulas.push(`s.anio = $${params.length}`);
    }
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
    const n = parseInt(total.rows[0].n, 10);
    res.json({ data: filas.rows, page, pageSize, total: n, totalPages: Math.ceil(n / pageSize) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Error consultando sentencias" });
  }
});

/** Columnas de detalle de sentencia: excluye `tsv` (redundante) y sobre todo
 * `embedding` (vector(384), ~7-8 KB de floats serializados, invisible para el
 * cliente) — nunca usar `s.*` acá. */
const CAMPOS_SENTENCIA_DETALLE = `
  s.id, s.fuente_id, s.numero, s.anio, s.sede, s.tipo, s.importancia,
  s.fecha_sentencia, s.iue, s.procedimiento, s.materias, s.firmantes,
  s.redactores, s.descriptores, s.descriptores_texto, s.resumen, s.texto,
  length(s.texto) AS texto_length, s.fecha_normalizacion`;

/** Una sentencia completa (texto incluido) + sus citas normativas. */
app.get("/api/sentencias/:fuenteId", limitarSentencia, async (req, res) => {
  try {
    const r = await pool.query(
      `SELECT ${CAMPOS_SENTENCIA_DETALLE} FROM sentencias s WHERE s.fuente_id = $1`,
      [req.params.fuenteId]
    );
    if (r.rows.length === 0) {
      res.status(404).json({ error: "Sentencia no encontrada" });
      return;
    }
    const sentencia = r.rows[0] as Record<string, unknown>;
    const citas = await pool.query(
      `
      SELECT c.tipo_norma, c.numero_norma, c.anio_norma, c.codigo, c.articulo, c.cita_texto
      FROM sentencias_citas c
      WHERE c.sentencia_id = $1
      ORDER BY c.id
      `,
      [sentencia.id]
    );
    res.set("Cache-Control", `public, max-age=${Math.floor(CACHE_LEY_TTL_MS / 1000)}`);
    res.json({ ...sentencia, citas: citas.rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Error consultando la sentencia" });
  }
});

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
 * Jurisprudencia que cita una norma dada (para la ficha de la ley en el
 * frontend): resuelve la norma por fuente_id y junta las citas por
 * (tipo, número[, año]). El orden por importancia curada y fecha se aplica
 * en el SQL, ANTES de recortar a 50 — así una norma muy citada no pierde
 * las sentencias ALTA en favor del orden arbitrario de scraping.
 */
app.get("/api/leyes/:fuenteId/sentencias", limitarSentencia, async (req, res) => {
  try {
    const norma = await pool.query<{ numero_ley: number; tipo_norma: string; anio_norma: number | null }>(
      `SELECT numero_ley, tipo_norma, anio_norma FROM leyes WHERE fuente_id = $1`,
      [req.params.fuenteId]
    );
    if (norma.rows.length === 0) {
      res.status(404).json({ error: "Norma no encontrada" });
      return;
    }
    const { numero_ley, tipo_norma, anio_norma } = norma.rows[0];

    let citaWhere: string;
    const params: unknown[] = [numero_ley];
    if (tipo_norma === "decreto" && anio_norma !== null) {
      params.push(anio_norma);
      citaWhere = `c.tipo_norma = 'decreto' AND c.numero_norma = $1 AND c.anio_norma = $2`;
    } else {
      citaWhere = `c.tipo_norma IN ('ley', 'decreto_ley') AND c.numero_norma = $1`;
    }

    const filas = await pool.query(
      `
      SELECT * FROM (
        SELECT DISTINCT ON (s.id) ${CAMPOS_SENTENCIA_LISTA}, c.articulo AS articulo_citado
        FROM sentencias s JOIN sentencias_citas c ON c.sentencia_id = s.id
        WHERE ${citaWhere}
        ORDER BY s.id DESC, c.articulo NULLS LAST
      ) t
      ORDER BY CASE t.importancia WHEN 'ALTA' THEN 0 WHEN 'MEDIA' THEN 1 WHEN 'BAJA' THEN 2 ELSE 3 END,
               t.fecha_sentencia DESC NULLS LAST
      LIMIT 50
      `,
      params
    );
    res.json({ fuenteId: req.params.fuenteId, total: filas.rows.length, data: filas.rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Error consultando jurisprudencia de la norma" });
  }
});

/**
 * Cooldown de voto por IP: como mucho un voto cada VENTANA_FEEDBACK_MS,
 * independientemente de la query o el artículo — evita que un cliente
 * infle feedback_relevancia en ráfaga. Extraído a rate-limit.ts (puro,
 * con reloj inyectable) para poder testearlo en unidad sin timers reales.
 */
const VENTANA_FEEDBACK_MS = 90_000;
const limitadorFeedback = crearLimitadorCooldown(VENTANA_FEEDBACK_MS);

/**
 * POST /api/feedback { q, fuenteId, articuloId? }: un lawyer PROPONE que una
 * norma (opcionalmente un artículo puntual, granularidad futura) es la
 * respuesta correcta para esa búsqueda. El voto SOLO crea/engorda una
 * propuesta 'pendiente' en feedback_relevancia — nunca boostea el ranking
 * por sí solo; boostea recién cuando un admin la aprueba desde el panel
 * (/api/admin/feedback/:id/aprobar en admin.ts, ver buscarFactoresAprobados
 * en server.ts). Nunca confía en nada calculado del lado cliente (ni
 * q_normalizada ni un eventual embedding): todo se recalcula server-side.
 */
app.post("/api/feedback", async (req, res) => {
  const ipHash = hashIp(ipReal(req));

  const cooldown = limitadorFeedback.intentar(ipHash);
  if (!cooldown.permitido) {
    res.set("Retry-After", String(Math.ceil(cooldown.esperaMs / 1000)));
    res.status(429).json({ error: "Esperá un momento antes de votar de nuevo" });
    return;
  }

  const q = typeof req.body?.q === "string" ? req.body.q.trim() : "";
  const fuenteId = typeof req.body?.fuenteId === "string" ? req.body.fuenteId.trim() : "";
  const articuloIdRaw = req.body?.articuloId;
  const tieneArticuloId = articuloIdRaw !== undefined && articuloIdRaw !== null;
  const articuloId = tieneArticuloId ? Number(articuloIdRaw) : null;

  if (!q || q.length > 500) {
    res.status(400).json({ error: "q inválido (no vacío, máximo 500 caracteres)" });
    return;
  }
  if (!fuenteId) {
    res.status(400).json({ error: "fuenteId inválido (no vacío)" });
    return;
  }
  if (tieneArticuloId && (!Number.isInteger(articuloId) || (articuloId as number) <= 0)) {
    res.status(400).json({ error: "articuloId inválido (entero positivo)" });
    return;
  }

  const qNormalizada = normalizarParaFeedback(q);
  if (!qNormalizada) {
    res.status(400).json({
      error: "El feedback no aplica a búsquedas por identificador exacto o sin términos conceptuales",
    });
    return;
  }

  const norma = await pool.query("SELECT 1 FROM leyes WHERE fuente_id = $1", [fuenteId]);
  if (norma.rows.length === 0) {
    res.status(404).json({ error: "No existe esa norma" });
    return;
  }

  if (tieneArticuloId) {
    const articulo = await pool.query(
      "SELECT 1 FROM leyes_articulos WHERE id = $1 AND fuente_id = $2",
      [articuloId, fuenteId]
    );
    if (articulo.rows.length === 0) {
      res.status(400).json({ error: "articuloId no existe o no pertenece a esa norma" });
      return;
    }
  }

  const votoPrevio = await pool.query(
    `INSERT INTO feedback_votos (ip_hash, q_normalizada, fuente_id)
     VALUES ($1, $2, $3)
     ON CONFLICT DO NOTHING
     RETURNING 1`,
    [ipHash, qNormalizada, fuenteId]
  );
  if (votoPrevio.rows.length === 0) {
    // Ya había votado exactamente esto antes: no suma de nuevo.
    const previo = await pool.query<{ votos: number }>(
      `SELECT votos FROM feedback_relevancia
       WHERE q_normalizada = $1 AND fuente_id = $2 AND COALESCE(articulo_id, 0) = COALESCE($3::int, 0)`,
      [qNormalizada, fuenteId, articuloId]
    );
    res.status(200).json({ ok: true, yaVotado: true, votos: previo.rows[0]?.votos ?? 0 });
    return;
  }

  // Voto nuevo: embedding server-side (nunca confiar en uno del cliente),
  // solo si pgvector está operativo (degradación limpia si no).
  let qEmbedding: number[] | null = null;
  if (await semanticaDisponible()) {
    try {
      qEmbedding = await embeberConsulta(qNormalizada);
    } catch (e) {
      console.warn(`⚠ No se pudo embeber la query de feedback: ${(e as Error).message}`);
    }
  }

  // q solo se guarda en el INSERT inicial (la query tal cual la escribió el
  // primer votante, para leerla en el panel) — el DO UPDATE no la toca. El
  // estado tampoco se toca acá: una propuesta rechazada que recibe más votos
  // sigue rechazada; una aprobada sigue aprobada y su factor de boost crece.
  const resultado = await pool.query<{ votos: number }>(
    qEmbedding
      ? `INSERT INTO feedback_relevancia (fuente_id, articulo_id, q, q_normalizada, votos, q_embedding)
         VALUES ($1, $2, $3, $4, 1, $5::vector)
         ON CONFLICT (q_normalizada, fuente_id, (COALESCE(articulo_id, 0)))
         DO UPDATE SET votos = feedback_relevancia.votos + 1, ultima_vez = now(), q_embedding = $5::vector
         RETURNING votos`
      : `INSERT INTO feedback_relevancia (fuente_id, articulo_id, q, q_normalizada, votos)
         VALUES ($1, $2, $3, $4, 1)
         ON CONFLICT (q_normalizada, fuente_id, (COALESCE(articulo_id, 0)))
         DO UPDATE SET votos = feedback_relevancia.votos + 1, ultima_vez = now()
         RETURNING votos`,
    qEmbedding
      ? [fuenteId, articuloId, q, qNormalizada, vectorALiteral(qEmbedding)]
      : [fuenteId, articuloId, q, qNormalizada]
  );

  res.status(201).json({ ok: true, votos: resultado.rows[0].votos });
});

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
 * que usarán los requests reales, y ADEMÁS su clave normalizada: desde que el
 * boost de feedback y el destacado comparan sobre `normalizarParaFeedback(q)`,
 * una búsqueda paga DOS embeddings distintos, y sin precalentar los dos el
 * primer usuario de cada query popular paga el miss del segundo.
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
      const clave = normalizarParaFeedback(q);
      if (clave && clave !== interp.textoConceptual) conceptuales.push(clave);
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
    .then(() => recargarSugerenciasSeguro())
    .then(() => iniciarServidor())
    .catch(e => {
      console.error("Error fatal corriendo migraciones:", e);
      process.exit(1);
    });
}
