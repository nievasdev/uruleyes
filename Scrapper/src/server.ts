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
import { interpretarQuery, QueryInterpretada, CorrectorTypos, normalizarParaFeedback, debeAplicarSemantica } from "./busqueda";
import { embeberConsulta, vectorALiteral, semanticaDisponible, precalentarConsultas } from "./embeddings";
import { fusionarRRF, factorBoost, totalCoincidencias } from "./ranking";
import { crearLimitador, crearRateLimitPorIp, cacheBusquedaMw, crearVerificadorSecretCliente } from "./middleware";
import { crearLimitadorCooldown } from "./rate-limit";
import { routerAdmin } from "./admin";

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
app.use("/api/buscar", crearRateLimitPorIp(MAX_BUSQUEDAS_POR_MINUTO, 60_000));
app.use("/api/buscar", cacheBusquedaMw);
app.use("/api/buscar", crearLimitador(MAX_INFLIGHT_BUSQUEDA));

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
 */
function registrarBusqueda(
  req: express.Request,
  endpoint: "leyes" | "articulos",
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

app.get("/health", (_req, res) => {
  res.json({ ok: true });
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
      `SELECT ordinal, numero, texto, notas, origen_texto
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

type TipoNorma = "ley" | "decreto" | "constitucion";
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
const CANDIDATOS_SEMANTICA = 50;
/** Constante k de Reciprocal Rank Fusion (valor estándar). */
const RRF_K = 60;
/**
 * Piso de similitud coseno para que un artículo entre al pool semántico.
 * Ojo: e5-small comprime las similitudes (~0.85-0.88 para casi todo lo
 * laboral, relevante o no), así que esto solo descarta candidatos
 * realmente lejanos — no separa fino. La separación fina la hace
 * PESO_RAMA_SEMANTICA.
 */
const UMBRAL_SIM_SEMANTICA = 0.85;
/**
 * Peso de la rama semántica en el RRF (la FTS pesa 1). Con 0.5, un hit
 * solo-semántico rankea como un hit FTS de posición ~2x: la semántica
 * complementa a la búsqueda por palabras, no compite de igual a igual
 * — reduce el ruido de candidatos cercanos-en-coseno pero irrelevantes
 * (presupuestos, rendiciones de cuentas con vocabulario laboral).
 */
const PESO_RAMA_SEMANTICA = 0.5;
/**
 * Factor que multiplica el score de una norma derogada en las búsquedas
 * CONCEPTUALES (leyes y artículos): las hunde por debajo de las vigentes
 * comparables sin excluirlas ni mandarlas ciegamente al fondo — una
 * derogada muy relevante sigue apareciendo (el chip "Derogada" de la UI
 * avisa). No aplica al modo 'filtros' (búsqueda por número o solo fechas):
 * quien pide una norma concreta la quiere aunque esté derogada.
 */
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
 * Mapa fuente_id → factor de boost para propuestas de feedback APROBADAS
 * cuya q_normalizada matchea la query actual (exacto primero; si no hay
 * ninguno y hay embeddings operativos, cae a similitud coseno del embedding
 * de la query >= UMBRAL_SIM_FEEDBACK). Reusado por /api/buscar/leyes y
 * /api/buscar/articulos — cada handler decide cómo mapear fuente_id a su
 * propia unidad de resultado (norma completa vs. artículos candidatos).
 * Nunca rompe la búsqueda: cualquier error se atrapa y degrada a "sin boost".
 */
async function buscarFactoresAprobados(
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

/** Campos de transparencia que acompañan toda respuesta de búsqueda. */
function metaBusqueda(
  q: string,
  interp: QueryInterpretada,
  modo: "and" | "or" | "filtros" | "sin_comillas",
  fraseExacta: boolean,
  tipo?: TipoNorma
) {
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
    },
    sinonimos: interp.sinonimosAplicados,
    correcciones: interp.correcciones,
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
app.get("/api/buscar/leyes", async (req, res) => {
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
  const factoresPorFuente = plan.texto
    ? await buscarFactoresAprobados(q, usarSemanticaLeyes, obtenerVecConsultaLeyes)
    : new Map<string, number>();

  /**
   * Filtros estructurados compartidos (numero_ley/artículo/decreto/
   * constitución/fechas/tipo) SIN el filtro de texto — separado de
   * construirWhereBase para que contarPorTipo pueda combinar el texto con
   * la rama semántica en un OR en vez de un AND (ver más abajo).
   * `incluirTipo` se apaga para el conteo por tipo_norma, que necesita el
   * mismo filtro de fecha/identificador pero SIN restringir por tipo — si
   * no, la pestaña inactiva siempre contaría 0.
   *
   * `opts.tipoOverride` fuerza `l.tipo_norma` a un valor específico
   * (ignorando el `?tipo=` de la query) y `opts.interpArg` permite pasar
   * una interpretación distinta a la del cierre (`interp`) — ambos los usa
   * `recontarTipoEscopado()` para recontar UN tipo puntual con la
   * interpretación ORIGINAL de la query, no la que ganó a nivel de corpus
   * completo (ver comentario ahí).
   */
  function construirFiltrosBase(
    params: unknown[],
    incluirTipo: boolean,
    opts?: { interpArg?: QueryInterpretada; tipoOverride?: TipoNorma }
  ): string[] {
    const ia = opts?.interpArg ?? interp;
    const where: string[] = [];
    if (opts?.tipoOverride) {
      params.push(opts.tipoOverride);
      where.push(`l.tipo_norma = $${params.length}`);
    } else {
      // Si la query trae un identificador que ya impone el tipo
      // (numero_ley, numero_decreto, constitución), ese identificador gana:
      // un ?tipo= contradictorio del cliente se ignora en vez de generar un
      // WHERE imposible (l.tipo_norma = 'ley' AND l.tipo_norma = 'decreto').
      const tipoImpuestoPorIdentificador = ia.numeroLey !== null || ia.numeroDecreto !== null || ia.soloConstitucion;
      if (incluirTipo && tipo && !tipoImpuestoPorIdentificador) {
        params.push(tipo);
        where.push(`l.tipo_norma = $${params.length}`);
      }
    }
    if (ia.numeroLey !== null) {
      params.push(ia.numeroLey);
      // numero_ley no es global para decretos (la numeración reinicia cada
      // año), así que una búsqueda por número de ley nunca debe matchear
      // decretos con ese mismo número.
      where.push(`l.numero_ley = $${params.length} AND l.tipo_norma = 'ley'`);
    }
    if (ia.numeroArticulo !== null) {
      // "ley N artículo M" combina ambos filtros: la ley debe tener ese
      // artículo. Identificador exacto (leyes_articulos.numero es TEXT),
      // nunca fuzzy.
      params.push(String(ia.numeroArticulo));
      where.push(
        `EXISTS (SELECT 1 FROM leyes_articulos a WHERE a.fuente_id = l.fuente_id AND a.numero = $${params.length})`
      );
    }
    if (ia.numeroDecreto !== null) {
      params.push(ia.numeroDecreto);
      // Igual que numero_ley: el identificador de decreto ya impone el
      // tipo, incondicionalmente (no se apaga con incluirTipo, mismo
      // criterio que solo_constitucion) — el filtro de decreto gana aunque
      // el cliente haya mandado ?tipo= contradictorio.
      where.push(`l.numero_ley = $${params.length} AND l.tipo_norma = 'decreto'`);
      if (ia.anioDecreto !== null) {
        params.push(ia.anioDecreto);
        where.push(`l.anio_norma = $${params.length}`);
      }
    }
    if (ia.soloConstitucion) {
      where.push(`l.tipo_norma = 'constitucion'`);
    }
    if (ia.fechaDesde) {
      params.push(ia.fechaDesde);
      where.push(`l.fecha_promulgacion >= $${params.length}`);
    }
    if (ia.fechaHasta) {
      params.push(ia.fechaHasta);
      where.push(`l.fecha_promulgacion <= $${params.length}`);
    }
    return where;
  }

  /** Arma el WHERE compartido (texto + filtros). Usado por `ejecutar()`. */
  function construirWhereBase(texto: string | null, params: unknown[], incluirTipo: boolean) {
    const where: string[] = [];
    let expr: string | null = null;

    if (texto && plan.fn) {
      params.push(texto);
      expr = `${plan.fn}('spanish_unaccent', $${params.length})`;
      where.push(`l.tsv @@ ${expr}`);
    }
    where.push(...construirFiltrosBase(params, incluirTipo));
    return { where, expr };
  }

  /**
   * Conteo de resultados por tipo_norma (para los contadores de las
   * pestañas Todos/Leyes/Decretos/Constitución del frontend, sin que el
   * usuario tenga que visitar cada una). Un solo GROUP BY, no varias
   * queries separadas.
   *
   * `vecConsulta` (opcional): si viene no-null, además de la condición FTS
   * se suma una condición de similitud semántica (mismo umbral que
   * /api/buscar/articulos, `UMBRAL_SIM_SEMANTICA`) sobre `leyes.embedding`,
   * unidas por OR (no se cuenta dos veces la misma norma: es un solo WHERE
   * con OR, no una unión de dos conteos separados). Si es null, el
   * comportamiento es el de siempre (solo FTS) — el llamador decide cuándo
   * corresponde pasar el vector vía `debeAplicarSemantica()`.
   */
  async function contarPorTipo(
    texto: string | null,
    vecConsulta: number[] | null = null
  ): Promise<{ ley: number; decreto: number; constitucion: number }> {
    const params: unknown[] = [];
    const where = construirFiltrosBase(params, false);

    const ramas: string[] = [];
    if (texto && plan.fn) {
      params.push(texto);
      ramas.push(`l.tsv @@ ${plan.fn}('spanish_unaccent', $${params.length})`);
    }
    if (vecConsulta) {
      params.push(vectorALiteral(vecConsulta));
      ramas.push(
        `(l.embedding IS NOT NULL AND l.embedding <=> $${params.length}::vector <= ${1 - UMBRAL_SIM_SEMANTICA})`
      );
    }
    if (ramas.length > 0) where.push(`(${ramas.join(" OR ")})`);

    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const r = await pool.query<{ tipo_norma: TipoNorma; total: number }>(
      `SELECT l.tipo_norma, count(*)::int AS total FROM leyes l ${whereSql} GROUP BY l.tipo_norma`,
      params
    );
    const conteos = { ley: 0, decreto: 0, constitucion: 0 };
    for (const fila of r.rows) conteos[fila.tipo_norma] = fila.total;
    return conteos;
  }

  /**
   * Cuenta normas de UN tipo_norma puntual (forzado, nunca el `?tipo=` de
   * la query) con un texto/función/vector arbitrarios y una interpretación
   * arbitraria (`interpArg`) — building block de `recontarTipoEscopado()`,
   * que necesita recontar con la interpretación ORIGINAL de la query, no
   * la que ganó a nivel de corpus completo (`interp`/`plan` del cierre).
   * Misma combinación FTS OR semántica que `contarPorTipo`, pero acotada a
   * un solo tipo en vez de agrupar los tres.
   */
  async function contarUnTipo(
    tipoNorma: TipoNorma,
    texto: string | null,
    fn: "to_tsquery" | "websearch_to_tsquery" | null,
    vecConsulta: number[] | null,
    interpArg: QueryInterpretada
  ): Promise<number> {
    const params: unknown[] = [];
    const where = construirFiltrosBase(params, false, { interpArg, tipoOverride: tipoNorma });

    const ramas: string[] = [];
    if (texto && fn) {
      params.push(texto);
      ramas.push(`l.tsv @@ ${fn}('spanish_unaccent', $${params.length})`);
    }
    if (vecConsulta) {
      params.push(vectorALiteral(vecConsulta));
      ramas.push(
        `(l.embedding IS NOT NULL AND l.embedding <=> $${params.length}::vector <= ${1 - UMBRAL_SIM_SEMANTICA})`
      );
    }
    if (ramas.length > 0) where.push(`(${ramas.join(" OR ")})`);

    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const r = await pool.query<{ total: number }>(`SELECT count(*)::int AS total FROM leyes l ${whereSql}`, params);
    return r.rows[0]?.total ?? 0;
  }

  async function ejecutar(texto: string | null) {
    const params: unknown[] = [];
    const { where, expr } = construirWhereBase(texto, params, true);
    if (where.length === 0) return null;

    // Snapshot de params ANTES de agregar los arrays del boost: la query de
    // conteo no necesita el JOIN de factores (no cambia cuántas filas matchean),
    // así que usa este snapshot y no los params extra de abajo.
    const paramsConteo = [...params];

    const whereSql = where.join(" AND ");
    // ts_headline re-tokeniza el texto que recibe: sobre el texto_completo
    // entero de leyes grandes (cientos de KB) cuesta ~300-450ms/query y
    // hundía /api/buscar/leyes bajo carga (ver docs/prueba-carga.md). Lo
    // acotamos a un prefijo: ~20× más rápido (≈15-20ms) y el fragmento
    // sigue siendo útil para casi todas las leyes (las grandes pierden el
    // resaltado solo si el término aparece muy profundo; el título pesa A).
    const HEADLINE_MAX_CHARS = 8000;

    // Boost por feedback aprobado: SOLO cuando hay expr (nunca en modo
    // 'filtros'). Join paramétrico con arrays paralelos fuente_id/factor vía
    // unnest — nada de interpolar strings. Si el mapa está vacío (no hubo
    // match aprobado, o pgvector no disponible), el JOIN ni se agrega.
    let joinFactor = "";
    let factorExpr = "1";
    if (expr && factoresPorFuente.size > 0) {
      const fuentes = [...factoresPorFuente.keys()];
      const factoresArr = fuentes.map(f => factoresPorFuente.get(f) as number);
      params.push(fuentes, factoresArr);
      joinFactor = `LEFT JOIN (SELECT * FROM unnest($${params.length - 1}::text[], $${params.length}::float[]) AS ff(fuente_id, factor)) ff ON ff.fuente_id = l.fuente_id`;
      factorExpr = "COALESCE(ff.factor, 1)";
    }

    // El rank publicado ya incluye la penalización por derogación y el boost
    // de feedback, así el orden que ve el cliente es exactamente el rank que
    // se le informa.
    const columnas = expr
      ? `ts_rank(l.tsv, ${expr})
           * CASE WHEN l.vigencia = 'derogada' THEN ${PENALIZACION_DEROGADA} ELSE 1 END
           * ${factorExpr} AS rank,
         ts_headline('spanish_unaccent', left(coalesce(l.texto_completo, l.titulo, ''), ${HEADLINE_MAX_CHARS}), ${expr},
                     'MaxWords=35, MinWords=15, MaxFragments=2, FragmentDelimiter= … ') AS fragmento`
      : `NULL::float AS rank, left(coalesce(l.texto_completo, l.titulo, ''), 300) AS fragmento`;
    const orden = expr ? "rank DESC, l.numero_ley DESC" : "l.numero_ley DESC";

    const [filasRes, totalRes] = await Promise.all([
      pool.query(
        `SELECT l.fuente_id, l.numero_ley, l.tipo_norma, l.anio_norma, l.titulo, l.resumen,
                l.temas, l.fecha_promulgacion, l.fecha_publicacion, l.acceso, l.vigencia,
                l.derogada_por, ${columnas}
         FROM leyes l
         ${joinFactor}
         WHERE ${whereSql}
         ORDER BY ${orden}
         LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, pageSize, offset]
      ),
      pool.query(`SELECT count(*)::int AS total FROM leyes l WHERE ${whereSql}`, paramsConteo),
    ]);

    return { filas: filasRes.rows, total: totalRes.rows[0].total as number };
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

  /**
   * Reconteo acotado a UN tipo_norma: replica la cascada and→or(→sin
   * comillas) que correría /api/buscar/articulos?tipo=T al abrir esa
   * pestaña — arrancando SIEMPRE desde la interpretación ORIGINAL de la
   * query (interpOriginal/planOriginal/fraseExactaOriginal de arriba), no
   * desde la que ganó a nivel de corpus completo.
   *
   * Por qué hace falta: la cascada de /api/buscar/leyes (arriba y abajo)
   * se decide GLOBALMENTE sobre el corpus entero — si el AND ya matchea
   * leyes o decretos, el fallback a OR/sin_comillas nunca se dispara, y
   * `contarPorTipo` cuenta con ese texto AND para los tres tipos. Pero un
   * tipo minoritario (típicamente Constitución, una sola norma) puede
   * necesitar un nivel más profundo de la MISMA cascada: si el usuario
   * entra a esa pestaña, /api/buscar/articulos?tipo=constitucion corre su
   * propia cascada ACOTADA a ese tipo, donde el AND sí puede dar 0 y caer a
   * OR con resultados — dejando el contador global en 0 mientras la
   * pestaña trae artículos. Solo se invoca para los tipos que el conteo
   * global dejó en 0 (a lo sumo 3 queries extra, aceptable).
   */
  async function recontarTipoEscopado(tipoNorma: TipoNorma): Promise<number> {
    // Nivel 1: AND con la interpretación original.
    const vecOriginal = debeAplicarSemantica(planOriginal.texto, usarSemanticaLeyes)
      ? await embeberConsulta(interpOriginal.textoConceptual)
      : null;
    let total = await contarUnTipo(tipoNorma, planOriginal.texto, planOriginal.fn, vecOriginal, interpOriginal);
    if (total > 0) return total;

    // Nivel 2: OR (mismo texto conceptual, no hace falta un vector nuevo).
    if (planOriginal.textoOr) {
      total = await contarUnTipo(tipoNorma, planOriginal.textoOr, planOriginal.fn, vecOriginal, interpOriginal);
      if (total > 0) return total;
    }

    // Nivel 3: sin comillas — solo si la query original traía una frase
    // entre comillas (mismo gate que la cascada global de abajo).
    if (fraseExactaOriginal) {
      // `q` ya pasó la guardia de null en el handler (parseQ), pero TS no
      // propaga ese estrechamiento dentro de esta closure — el ?? "" es inerte.
      const interpSinComillas = await interpretarQuery((q ?? "").replace(/"/g, " "), corregirTypos);
      const planSinComillas = planificarTsquery(interpSinComillas);
      if (planSinComillas.texto) {
        const vecSinComillas = debeAplicarSemantica(planSinComillas.texto, usarSemanticaLeyes)
          ? await embeberConsulta(interpSinComillas.textoConceptual)
          : null;
        total = await contarUnTipo(
          tipoNorma,
          planSinComillas.texto,
          planSinComillas.fn,
          vecSinComillas,
          interpSinComillas
        );
        if (total > 0) return total;
        if (planSinComillas.textoOr) {
          total = await contarUnTipo(
            tipoNorma,
            planSinComillas.textoOr,
            planSinComillas.fn,
            vecSinComillas,
            interpSinComillas
          );
          if (total > 0) return total;
        }
      }
    }
    return 0;
  }

  /**
   * Filtros estructurados para el JOIN leyes_articulos↔leyes (mismos
   * campos que construirFiltrosBase, pero sobre los alias `a`/`l` de
   * /api/buscar/articulos en vez de solo `l`) — building block del conteo
   * de ARTÍCULOS de un tipo puntual (ver más abajo). `tipoOverride` fuerza
   * `l.tipo_norma`, igual que en construirFiltrosBase.
   */
  function construirFiltrosArticuloEscopado(
    tipoNorma: TipoNorma,
    interpArg: QueryInterpretada,
    params: unknown[]
  ): string[] {
    const where: string[] = [];
    params.push(tipoNorma);
    where.push(`l.tipo_norma = $${params.length}`);
    if (interpArg.numeroLey !== null) {
      params.push(interpArg.numeroLey);
      where.push(`l.numero_ley = $${params.length} AND l.tipo_norma = 'ley'`);
    }
    if (interpArg.numeroArticulo !== null) {
      params.push(String(interpArg.numeroArticulo));
      where.push(`a.numero = $${params.length}`);
    }
    if (interpArg.numeroDecreto !== null) {
      params.push(interpArg.numeroDecreto);
      where.push(`l.numero_ley = $${params.length} AND l.tipo_norma = 'decreto'`);
      if (interpArg.anioDecreto !== null) {
        params.push(interpArg.anioDecreto);
        where.push(`l.anio_norma = $${params.length}`);
      }
    }
    if (interpArg.soloConstitucion) {
      where.push(`l.tipo_norma = 'constitucion'`);
    }
    if (interpArg.fechaDesde) {
      params.push(interpArg.fechaDesde);
      where.push(`l.fecha_promulgacion >= $${params.length}`);
    }
    if (interpArg.fechaHasta) {
      params.push(interpArg.fechaHasta);
      where.push(`l.fecha_promulgacion <= $${params.length}`);
    }
    return where;
  }

  /** Ids de artículos de un tipo puntual que matchean por FTS — misma ventana/orden que idsFts() de /api/buscar/articulos. */
  async function idsArticulosFtsTipo(
    tipoNorma: TipoNorma,
    texto: string,
    fn: "to_tsquery" | "websearch_to_tsquery",
    interpArg: QueryInterpretada
  ): Promise<number[]> {
    const params: unknown[] = [texto];
    const expr = `${fn}('spanish_unaccent', $1)`;
    const where = [`a.tsv @@ ${expr}`, ...construirFiltrosArticuloEscopado(tipoNorma, interpArg, params)];
    const r = await pool.query<{ id: number }>(
      `SELECT a.id FROM leyes_articulos a
       JOIN leyes l ON l.fuente_id = a.fuente_id
       WHERE ${where.join(" AND ")}
       ORDER BY ts_rank(a.tsv, ${expr}) DESC, l.numero_ley DESC, a.ordinal
       LIMIT ${CANDIDATOS_FTS}`,
      params
    );
    return r.rows.map(f => f.id);
  }

  /** Conteo EXACTO de artículos de un tipo puntual que matchean por FTS — igual que contarFts() de /api/buscar/articulos. */
  async function contarArticulosFtsTipo(
    tipoNorma: TipoNorma,
    texto: string,
    fn: "to_tsquery" | "websearch_to_tsquery",
    interpArg: QueryInterpretada
  ): Promise<number> {
    const params: unknown[] = [texto];
    const expr = `${fn}('spanish_unaccent', $1)`;
    const where = [`a.tsv @@ ${expr}`, ...construirFiltrosArticuloEscopado(tipoNorma, interpArg, params)];
    const r = await pool.query<{ total: number }>(
      `SELECT count(*)::int AS total FROM leyes_articulos a
       JOIN leyes l ON l.fuente_id = a.fuente_id
       WHERE ${where.join(" AND ")}`,
      params
    );
    return r.rows[0]?.total ?? 0;
  }

  /** Ids de artículos de un tipo puntual por similitud semántica — igual que idsSemantica() de /api/buscar/articulos. */
  async function idsArticulosSemanticaTipo(
    tipoNorma: TipoNorma,
    vec: number[],
    interpArg: QueryInterpretada
  ): Promise<number[]> {
    const params: unknown[] = [vectorALiteral(vec)];
    const where = [
      "a.embedding IS NOT NULL",
      `a.embedding <=> $1::vector <= ${1 - UMBRAL_SIM_SEMANTICA}`,
      ...construirFiltrosArticuloEscopado(tipoNorma, interpArg, params),
    ];
    const r = await pool.query<{ id: number }>(
      `SELECT a.id FROM leyes_articulos a
       JOIN leyes l ON l.fuente_id = a.fuente_id
       WHERE ${where.join(" AND ")}
       ORDER BY a.embedding <=> $1::vector
       LIMIT ${CANDIDATOS_SEMANTICA}`,
      params
    );
    return r.rows.map(f => f.id);
  }

  /**
   * Total de ARTÍCULOS de un tipo puntual que /api/buscar/articulos?tipo=T
   * reportaría como `totalCoincidencias` para esta misma query (FTS+
   * semántica, cascada and→or→sin_comillas, mismo criterio/umbrales/
   * constantes que ese endpoint — CANDIDATOS_FTS/CANDIDATOS_SEMANTICA/
   * UMBRAL_SIM_SEMANTICA/debeAplicarSemantica/totalCoincidencias, ninguno
   * duplicado). Usado SOLO para conteos.constitucion (ver más abajo): esa
   * pestaña del frontend lista ARTÍCULOS, a diferencia de ley/decreto que
   * listan NORMAS (Buscador.tsx, uruleyes-frontend) — necesita esta unidad
   * distinta, no la de recontarTipoEscopado (que cuenta NORMAS).
   */
  async function totalArticulosTipoEscopado(tipoNorma: TipoNorma): Promise<number> {
    /** Un nivel de la cascada FTS(and→or)+semántica, mismo criterio que computarResultados() de /api/buscar/articulos. */
    async function nivel(
      textoAnd: string,
      textoOr: string | null,
      fn: "to_tsquery" | "websearch_to_tsquery",
      interpArg: QueryInterpretada
    ): Promise<{ ftsVacio: boolean; total: number }> {
      let textoUsado = textoAnd;
      let ftsIds = await idsArticulosFtsTipo(tipoNorma, textoAnd, fn, interpArg);
      if (ftsIds.length === 0 && textoOr) {
        ftsIds = await idsArticulosFtsTipo(tipoNorma, textoOr, fn, interpArg);
        textoUsado = textoOr;
      }
      const ftsVacio = ftsIds.length === 0;

      const vec = debeAplicarSemantica(textoAnd, usarSemanticaLeyes)
        ? await embeberConsulta(interpArg.textoConceptual)
        : null;
      const semIds = vec ? await idsArticulosSemanticaTipo(tipoNorma, vec, interpArg) : [];

      const ftsSet = new Set(ftsIds);
      const soloSemantica = semIds.filter(id => !ftsSet.has(id)).length;
      const ftsCount =
        ftsIds.length < CANDIDATOS_FTS ? ftsIds.length : await contarArticulosFtsTipo(tipoNorma, textoUsado, fn, interpArg);

      return { ftsVacio, total: totalCoincidencias(ftsCount, soloSemantica) };
    }

    if (!planOriginal.texto || !planOriginal.fn) return 0;
    let resultado = await nivel(planOriginal.texto, planOriginal.textoOr, planOriginal.fn, interpOriginal);

    // Fallback "sin comillas", mismo disparador que /api/buscar/articulos:
    // ftsVacio (no total===0 — con semántica activa puede haber candidatos
    // puramente semánticos con la frase entre comillas).
    if (fraseExactaOriginal && resultado.ftsVacio) {
      const interpSinComillas = await interpretarQuery((q ?? "").replace(/"/g, " "), corregirTypos);
      const planSinComillas = planificarTsquery(interpSinComillas);
      if (planSinComillas.texto && planSinComillas.fn) {
        resultado = await nivel(planSinComillas.texto, planSinComillas.textoOr, planSinComillas.fn, interpSinComillas);
      }
      // Sin comillas no quedó texto (puras stopwords): se mantiene el
      // resultado de la vía con comillas, mismo criterio que el resto del
      // handler.
    }

    return resultado.total;
  }

  /**
   * conteos.constitucion en unidad ARTÍCULOS (ver totalArticulosTipoEscopado):
   * cubre tanto el camino con texto conceptual (cascada FTS+semántica) como
   * el camino "solo filtros" (sin plan.texto: cuenta exacto, igual que la
   * rama sin-texto-conceptual de /api/buscar/articulos).
   */
  async function contarArticulosConstitucion(): Promise<number> {
    if (!planOriginal.texto) {
      const params: unknown[] = [];
      const where = construirFiltrosArticuloEscopado("constitucion", interpOriginal, params);
      const r = await pool.query<{ total: number }>(
        `SELECT count(*)::int AS total FROM leyes_articulos a
         JOIN leyes l ON l.fuente_id = a.fuente_id
         WHERE ${where.join(" AND ")}`,
        params
      );
      return r.rows[0]?.total ?? 0;
    }
    return totalArticulosTipoEscopado("constitucion");
  }

  let modo: "and" | "or" | "filtros" | "sin_comillas" = plan.texto ? "and" : "filtros";
  let textoUsado = plan.texto;
  let resultado = await ejecutar(plan.texto);
  if (resultado === null) {
    res.status(400).json({ error: "No se pudo interpretar la búsqueda (sin términos ni filtros)" });
    return;
  }
  if (resultado.total === 0 && plan.textoOr) {
    const conOr = await ejecutar(plan.textoOr);
    if (conOr && conOr.total > 0) {
      modo = "or";
      textoUsado = plan.textoOr;
      resultado = conOr;
    }
  }

  // Fallback "sin comillas": la frase exacta entre comillas no machea nada
  // (ni en AND ni en el OR de arriba, que para una sola frase entre comillas
  // no aplica). Reinterpretamos la query sin las comillas —sinónimos y typos
  // vuelven a jugar— y repetimos la cascada AND→OR con el plan nuevo.
  if (resultado.total === 0 && fraseExacta) {
    const interpComillas = interp;
    const planComillas = plan;
    interp = await interpretarQuery(q.replace(/"/g, " "), corregirTypos);
    plan = planificarTsquery(interp);
    const sinComillas = await ejecutar(plan.texto);
    if (sinComillas !== null) {
      // Recién acá confirmamos que la reinterpretación sin comillas produjo
      // una búsqueda ejecutable — si no, el else de abajo revierte todo
      // (interp, plan Y modo) y nunca llegamos a este punto.
      modo = "sin_comillas";
      textoUsado = plan.texto;
      resultado = sinComillas;
      if (resultado.total === 0 && plan.textoOr) {
        const conOr = await ejecutar(plan.textoOr);
        if (conOr && conOr.total > 0) {
          textoUsado = plan.textoOr;
          resultado = conOr;
        }
      }
    } else {
      // Sin comillas no quedó texto ni filtros (frase de puras stopwords):
      // volvemos al plan original para que contarPorTipo siga contando con
      // el filtro de texto de la vía con comillas y no el corpus entero.
      interp = interpComillas;
      plan = planComillas;
    }
  }

  // Rama semántica del conteo: mismo criterio que /api/buscar/articulos
  // (debeAplicarSemantica, busqueda.ts) — hace falta texto conceptual
  // (textoUsado, ya resuelto tras la cascada and→or→sin_comillas de arriba)
  // y que la búsqueda semántica esté operativa. El vector se recalcula acá
  // (no se reusa vecConsultaLeyes, que puede haber quedado cacheado con el
  // textoConceptual de ANTES de la cascada sin_comillas si buscarFactoresAprobados
  // ya lo disparó) para que el conteo semantice exactamente la interpretación
  // final, igual que la búsqueda que ve el usuario.
  const aplicarSemanticaConteo = debeAplicarSemantica(textoUsado, usarSemanticaLeyes);
  const vecConteo = aplicarSemanticaConteo ? await embeberConsulta(interp.textoConceptual) : null;
  const conteos = await contarPorTipo(textoUsado, vecConteo);

  // Reconteo acotado por tipo — SOLO ley/decreto (ver recontarTipoEscopado
  // más arriba): la cascada de arriba se resuelve GLOBALMENTE sobre el
  // corpus completo, así que un tipo que quedó en 0 puede necesitar un
  // nivel más profundo de esa MISMA cascada acotado a sí mismo —
  // exactamente lo que traería su pestaña al abrirse. Si no hay texto
  // conceptual (modo 'filtros'), no hay cascada que profundizar: los tres
  // tipos comparten el mismo filtro estructural.
  if (planOriginal.texto !== null) {
    for (const tipoNorma of ["ley", "decreto"] as const) {
      if (conteos[tipoNorma] === 0) {
        conteos[tipoNorma] = await recontarTipoEscopado(tipoNorma);
      }
    }
  }

  // conteos.constitucion es un caso aparte: a diferencia de ley/decreto (que
  // listan NORMAS en su pestaña), la pestaña Constitución del frontend lista
  // ARTÍCULOS (Buscador.tsx: /api/buscar/articulos?tipo=constitucion — una
  // "norma" con 1 resultado sería inútil para buscar dentro de ella). Por
  // eso este conteo SIEMPRE se recalcula en esa unidad distinta —contando
  // artículos, no la norma "Constitución" (que es una sola fila en
  // `leyes`)—, para que coincida con lo que el usuario ve al abrir esa
  // pestaña, sea cual sea el valor que dejó el conteo a nivel norma arriba.
  conteos.constitucion = await contarArticulosConstitucion();

  res.json({
    ...metaBusqueda(q, interp, modo, modo === "sin_comillas" ? false : fraseExacta, tipo),
    semantica: modo === "filtros" ? false : usarSemanticaLeyes,
    conteos,
    data: resultado.filas,
    page,
    pageSize,
    total: resultado.total,
    totalPages: Math.max(1, Math.ceil(resultado.total / pageSize)),
  });
  registrarBusqueda(req, "leyes", q, modo, resultado.total);
});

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
app.get("/api/buscar/articulos", async (req, res) => {
  const q = parseQ(req, res);
  if (q === null) return;
  const tipo = parseTipo(req, res);
  if (tipo === false) return;
  const { page, pageSize } = parsePaginacion(req.query);
  const offset = (page - 1) * pageSize;

  let interp = await interpretarQuery(q, corregirTypos);
  let plan = planificarTsquery(interp);
  // Ver comentario equivalente en /api/buscar/leyes: solo comillas activan
  // la cascada sin comillas de abajo.
  const fraseExacta = interp.usarWebsearch && interp.textoConceptual.includes('"');

  // Filtros estructurados compartidos por todas las ramas.
  function filtros(params: unknown[]): string[] {
    const where: string[] = [];
    // El identificador de la query (numero_ley/numero_decreto/constitución)
    // ya impone el tipo: un ?tipo= contradictorio se ignora en vez de armar
    // un WHERE imposible (mismo criterio que en /api/buscar/leyes).
    const tipoImpuestoPorIdentificador =
      interp.numeroLey !== null || interp.numeroDecreto !== null || interp.soloConstitucion;
    if (tipo && !tipoImpuestoPorIdentificador) {
      params.push(tipo);
      where.push(`l.tipo_norma = $${params.length}`);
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
      // "2 bis"...), nunca fuzzy. Combina con numero_ley si ambos están
      // presentes ("ley 19889 articulo 5").
      params.push(String(interp.numeroArticulo));
      where.push(`a.numero = $${params.length}`);
    }
    if (interp.numeroDecreto !== null) {
      params.push(interp.numeroDecreto);
      // Igual criterio que numero_ley/solo_constitucion: el identificador
      // de decreto impone el tipo incondicionalmente.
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
      `SELECT a.id, a.fuente_id, a.ordinal, a.numero, a.texto, a.notas, a.origen_texto,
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
        `SELECT a.id, a.fuente_id, a.ordinal, a.numero, a.texto, a.notas, a.origen_texto,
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
      ...metaBusqueda(q, interp, "filtros", false, tipo),
      semantica: false,
      data: filasRes.rows,
      page,
      pageSize,
      total,
      totalCoincidencias: total, // solo filtros: paginación SQL real, total exacto
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
    });
    registrarBusqueda(req, "articulos", q, "filtros", total);
    return;
  }

  // ── Camino con texto: FTS (+ semántica si está operativa), fusión RRF ──

  /** Ids candidatos por FTS, ordenados por ts_rank (ventana de ranking). */
  async function idsFts(texto: string): Promise<number[]> {
    const params: unknown[] = [texto];
    const expr = `${plan.fn}('spanish_unaccent', $1)`;
    const where = [`a.tsv @@ ${expr}`, ...filtros(params)];
    const r = await pool.query<{ id: number }>(
      `SELECT a.id FROM leyes_articulos a
       JOIN leyes l ON l.fuente_id = a.fuente_id
       WHERE ${where.join(" AND ")}
       ORDER BY ts_rank(a.tsv, ${expr}) DESC, l.numero_ley DESC, a.ordinal
       LIMIT ${CANDIDATOS_FTS}`,
      params
    );
    return r.rows.map(f => f.id);
  }

  /** Conteo exacto de artículos que machean la rama FTS (con los filtros). */
  async function contarFts(texto: string): Promise<number> {
    const params: unknown[] = [texto];
    const expr = `${plan.fn}('spanish_unaccent', $1)`;
    const where = [`a.tsv @@ ${expr}`, ...filtros(params)];
    const r = await pool.query<{ total: number }>(
      `SELECT count(*)::int AS total FROM leyes_articulos a
       JOIN leyes l ON l.fuente_id = a.fuente_id
       WHERE ${where.join(" AND ")}`,
      params
    );
    return r.rows[0].total;
  }

  // Embedding de la query: se computa una sola vez y se reusa tanto para la
  // rama semántica como para el boost de feedback (buscarPromovidos), que
  // solo lo necesita si no hubo match exacto de q_normalizada.
  let vecConsulta: number[] | null = null;
  async function obtenerVecConsulta(): Promise<number[]> {
    if (!vecConsulta) vecConsulta = await embeberConsulta(interp.textoConceptual);
    return vecConsulta;
  }

  /** Ids candidatos por similitud coseno de embeddings. */
  async function idsSemantica(): Promise<number[]> {
    const vec = await obtenerVecConsulta();
    const params: unknown[] = [vectorALiteral(vec)];
    const where = [
      "a.embedding IS NOT NULL",
      `a.embedding <=> $1::vector <= ${1 - UMBRAL_SIM_SEMANTICA}`,
      ...filtros(params),
    ];
    const r = await pool.query<{ id: number }>(
      `SELECT a.id FROM leyes_articulos a
       JOIN leyes l ON l.fuente_id = a.fuente_id
       WHERE ${where.join(" AND ")}
       ORDER BY a.embedding <=> $1::vector
       LIMIT ${CANDIDATOS_SEMANTICA}`,
      params
    );
    return r.rows.map(f => f.id);
  }

  const usarSemantica = await haySemantica();

  /**
   * Ids de candidatos que pertenecen a una norma derogada, para penalizar
   * su score en la fusión (una sola query sobre la unión de ambas ramas,
   * ≤ CANDIDATOS_FTS + CANDIDATOS_SEMANTICA ids).
   */
  async function idsDerogados(ids: number[]): Promise<Set<number>> {
    if (ids.length === 0) return new Set();
    const r = await pool.query<{ id: number }>(
      `SELECT a.id FROM leyes_articulos a
       JOIN leyes l ON l.fuente_id = a.fuente_id
       WHERE a.id = ANY($1::int[]) AND l.vigencia = 'derogada'`,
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
    if (factoresPorFuente.size === 0) return promovidos;
    try {
      const r = await pool.query<{ id: number; fuente_id: string }>(
        `SELECT id, fuente_id FROM leyes_articulos WHERE id = ANY($1)`,
        [candidatosIds]
      );
      for (const fila of r.rows) {
        const factor = factoresPorFuente.get(fila.fuente_id);
        if (factor !== undefined) promovidos.set(fila.id, factor);
      }
    } catch (e) {
      console.warn(`⚠ Boost de feedback omitido (mapeo a artículos): ${(e as Error).message}`);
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
    let modo: "and" | "or" = "and";
    let textoUsado = textoInicial;
    let ftsIds = await idsFts(textoInicial);
    if (ftsIds.length === 0 && plan.textoOr) {
      ftsIds = await idsFts(plan.textoOr);
      if (ftsIds.length > 0) {
        modo = "or";
        textoUsado = plan.textoOr;
      }
    }
    // `total === 0` no alcanza para decidir si la rama FTS matcheó algo: con
    // semántica activa, candidatos puramente semánticos pueden dejar `total`
    // > 0 aunque la frase entre comillas no matcheara nada por texto. La
    // cascada "sin comillas" de abajo necesita esta señal específica.
    const ftsVacio = ftsIds.length === 0;

    const semIds = usarSemantica ? await idsSemantica() : [];
    const candidatos = [...new Set([...ftsIds, ...semIds])];
    const penalizados = await idsDerogados(candidatos);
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
    // "N coincidencias · mostrando las M más relevantes". Solo pedimos el
    // count(*) exacto si el pool FTS llegó al tope (si no, ya lo sabemos).
    const total = ordenados.length;
    const ftsSet = new Set(ftsIds);
    const soloSemantica = semIds.filter(id => !ftsSet.has(id)).length;
    const ftsCount = ftsIds.length < CANDIDATOS_FTS ? ftsIds.length : await contarFts(textoUsado);
    const totalCoincidencias = ftsCount + soloSemantica;

    const pagina = ordenados.slice(offset, offset + pageSize);

    const filas = (await detalles(pagina, textoUsado)).map(f => ({
      ...f,
      origen: origen.get(f.id) ?? "fts",
    }));

    return { modo, textoUsado, total, totalCoincidencias, filas, ftsVacio };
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
  // `idsSemantica` lee `interp.textoConceptual` por closure, así que ya usa
  // el texto sin comillas tras la reasignación.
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
    ...metaBusqueda(q, interp, modo, fraseExactaFinal, tipo),
    semantica: usarSemantica,
    data: resultado.filas,
    page,
    pageSize,
    total: resultado.total,
    totalCoincidencias: resultado.totalCoincidencias,
    totalPages: Math.max(1, Math.ceil(resultado.total / pageSize)),
  });
  registrarBusqueda(req, "articulos", q, modo, resultado.total);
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
    .then(() => iniciarServidor())
    .catch(e => {
      console.error("Error fatal corriendo migraciones:", e);
      process.exit(1);
    });
}
