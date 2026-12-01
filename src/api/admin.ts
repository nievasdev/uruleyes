/**
 * admin.ts
 * ──────────────────────────────────────────────────────────
 * Endpoints de administración interna (panel interno, NO públicos):
 * lectura paginada y agregados de busquedas_log. Viven en un módulo
 * aparte de server.ts (que ya es grande) y se montan con
 * `app.use("/api/admin", routerAdmin)`.
 *
 * Auth: header X-Admin-Key comparado contra process.env.ADMIN_KEY con
 * crypto.timingSafeEqual (comparación en tiempo constante). Sin
 * ADMIN_KEY seteado en el entorno, estos endpoints quedan APAGADOS por
 * defecto: siempre 401, sin distinguir el motivo. No cachean (son
 * datos internos, siempre frescos — a diferencia de cacheBusquedaMw o
 * la caché de ley, que son para tráfico público) ni registran nada en
 * busquedas_log (no son búsquedas de usuarios finales); sí llevan el
 * mismo rate limit por IP que /api/buscar.
 * ──────────────────────────────────────────────────────────
 */
import express from "express";
import * as crypto from "node:crypto";
import { pool } from "../comun/db";
import { crearRateLimitPorIp } from "./middleware";
import { recargarSinonimos } from "../comun/sinonimos-db";
import { recargarAliasLeyes } from "../comun/alias-leyes-db";
import { recargarSugerencias } from "../comun/sugerencias-db";
import { invalidarCacheDestacados } from "../comun/destacados-db";
import { normalizarParaFeedback } from "./buscar/interpretar";
import { embeberConsulta, semanticaDisponible } from "../comun/embeddings/pool";
import { toVectorLiteral as vectorALiteral } from "../comun/embeddings/embedding-model";

export const routerAdmin = express.Router();

/**
 * Compara X-Admin-Key contra ADMIN_KEY. process.env.ADMIN_KEY se lee EN CADA
 * REQUEST (no una vez al importar el módulo) para que la env var pueda
 * setearse/borrarse en tests sin depender del orden de carga de crearApp().
 * timingSafeEqual exige buffers del MISMO largo — si difieren, 401 directo
 * sin llamarla (si no, tira una excepción).
 */
function authAdmin(req: express.Request, res: express.Response, next: express.NextFunction): void {
  const claveEsperada = process.env.ADMIN_KEY;
  if (!claveEsperada) {
    res.status(401).json({ error: "No autorizado" });
    return;
  }
  const claveRecibida = String(req.header("X-Admin-Key") ?? "");
  const bufEsperado = Buffer.from(claveEsperada);
  const bufRecibido = Buffer.from(claveRecibida);
  if (bufEsperado.length !== bufRecibido.length || !crypto.timingSafeEqual(bufEsperado, bufRecibido)) {
    res.status(401).json({ error: "No autorizado" });
    return;
  }
  next();
}

routerAdmin.use(authAdmin);
routerAdmin.use(crearRateLimitPorIp(60, 60_000));

const PAGE_SIZE_DEFAULT = 50;
const PAGE_SIZE_MAX = 200;

/**
 * Paginación propia de /api/admin: mismo patrón que parsePaginacion de
 * server.ts, pero con default 50 y tope 200 (en vez de 20/100) — se
 * mantiene separada para no tocar los defaults de las rutas públicas.
 */
function parsePaginacionAdmin(query: express.Request["query"]): { page: number; pageSize: number } {
  const page = Math.max(1, parseInt(String(query.page ?? "1"), 10) || 1);
  const pageSizeRaw = parseInt(String(query.pageSize ?? PAGE_SIZE_DEFAULT), 10) || PAGE_SIZE_DEFAULT;
  const pageSize = Math.min(PAGE_SIZE_MAX, Math.max(1, pageSizeRaw));
  return { page, pageSize };
}

/** Escapa los comodines de LIKE/ILIKE (% y _) en input de usuario, con \ como escape. */
function escaparLike(s: string): string {
  return s.replace(/[\\%_]/g, c => "\\" + c);
}

/** true si `raw` parsea como fecha (ISO 8601 u YYYY-MM-DD). */
function fechaValida(raw: string): boolean {
  return !Number.isNaN(Date.parse(raw));
}

const ENDPOINTS_VALIDOS = ["leyes", "articulos", "sentencias"] as const;

/**
 * Arma el WHERE + params compartido por ambos endpoints a partir de los
 * query params de filtro. `conFiltrosDeListado` habilita texto/endpoint/
 * modo/sinResultados/ipHash (solo /busquedas; /busquedas/agregados solo
 * usa desde/hasta). Devuelve null (y ya respondió 400) si algún filtro
 * es inválido.
 */
function construirFiltros(
  req: express.Request,
  res: express.Response,
  conFiltrosDeListado: boolean
): { where: string[]; params: unknown[] } | null {
  const where: string[] = [];
  const params: unknown[] = [];

  if (conFiltrosDeListado && req.query.texto !== undefined) {
    const texto = String(req.query.texto);
    params.push(`%${escaparLike(texto)}%`);
    where.push(`(q ILIKE $${params.length} OR q_normalizada ILIKE $${params.length})`);
  }

  if (req.query.desde !== undefined) {
    const desde = String(req.query.desde);
    if (!fechaValida(desde)) {
      res.status(400).json({ error: "Parámetro desde inválido (usar ISO 8601 o YYYY-MM-DD)" });
      return null;
    }
    params.push(desde);
    where.push(`ts >= $${params.length}::timestamptz`);
  }

  if (req.query.hasta !== undefined) {
    const hasta = String(req.query.hasta);
    if (!fechaValida(hasta)) {
      res.status(400).json({ error: "Parámetro hasta inválido (usar ISO 8601 o YYYY-MM-DD)" });
      return null;
    }
    params.push(hasta);
    where.push(`ts <= $${params.length}::timestamptz`);
  }

  if (conFiltrosDeListado && req.query.endpoint !== undefined) {
    const endpoint = String(req.query.endpoint);
    if (!ENDPOINTS_VALIDOS.includes(endpoint as (typeof ENDPOINTS_VALIDOS)[number])) {
      res.status(400).json({ error: `Parámetro endpoint inválido (usar: ${ENDPOINTS_VALIDOS.join("|")})` });
      return null;
    }
    params.push(endpoint);
    where.push(`endpoint = $${params.length}`);
  }

  if (conFiltrosDeListado && req.query.modo !== undefined) {
    params.push(String(req.query.modo));
    where.push(`modo = $${params.length}`);
  }

  if (conFiltrosDeListado && req.query.sinResultados === "1") {
    where.push(`total = 0`);
  }

  if (conFiltrosDeListado && req.query.ipHash !== undefined) {
    params.push(String(req.query.ipHash));
    where.push(`ip_hash = $${params.length}`);
  }

  return { where, params };
}

/**
 * GET /api/admin/busquedas — lectura paginada de busquedas_log, más
 * reciente primero (ts DESC, id DESC). Todos los filtros son opcionales
 * y combinables.
 */
routerAdmin.get("/busquedas", async (req, res) => {
  const filtros = construirFiltros(req, res, true);
  if (!filtros) return;
  const { where, params } = filtros;
  const { page, pageSize } = parsePaginacionAdmin(req.query);
  const offset = (page - 1) * pageSize;
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";

  const [filasRes, totalRes] = await Promise.all([
    pool.query(
      `SELECT id, ts, q, q_normalizada, endpoint, modo, total, ip_hash
       FROM busquedas_log
       ${whereSql}
       ORDER BY ts DESC, id DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, pageSize, offset]
    ),
    pool.query(`SELECT count(*)::int AS total FROM busquedas_log ${whereSql}`, params),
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
 * GET /api/admin/busquedas/agregados — métricas resumidas de
 * busquedas_log en un rango de fechas: totales, usuarios únicos, tasa
 * de "sin resultados" y los términos más buscados (en general y entre
 * los que no encontraron nada).
 */
routerAdmin.get("/busquedas/agregados", async (req, res) => {
  const filtros = construirFiltros(req, res, false);
  if (!filtros) return;
  const { where, params } = filtros;
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  // Mismo WHERE de fechas + total = 0, para topSinResultados.
  const whereSinResultadosSql = whereSql ? `${whereSql} AND total = 0` : "WHERE total = 0";

  const [totalesRes, topQueriesRes, topSinResultadosRes] = await Promise.all([
    pool.query(
      `SELECT count(*)::int AS total,
              count(DISTINCT ip_hash)::int AS usuarios_unicos,
              count(*) FILTER (WHERE total = 0)::int AS sin_resultados
       FROM busquedas_log ${whereSql}`,
      params
    ),
    pool.query(
      `SELECT q_normalizada, count(*)::int AS veces, count(DISTINCT ip_hash)::int AS usuarios
       FROM busquedas_log
       ${whereSql ? `${whereSql} AND q_normalizada <> ''` : `WHERE q_normalizada <> ''`}
       GROUP BY q_normalizada
       ORDER BY veces DESC
       LIMIT 10`,
      params
    ),
    pool.query(
      `SELECT q_normalizada, count(*)::int AS veces, count(DISTINCT ip_hash)::int AS usuarios
       FROM busquedas_log
       ${whereSinResultadosSql} AND q_normalizada <> ''
       GROUP BY q_normalizada
       ORDER BY veces DESC
       LIMIT 10`,
      params
    ),
  ]);

  const fila = totalesRes.rows[0] as { total: number; usuarios_unicos: number; sin_resultados: number };
  const pct = fila.total === 0 ? 0 : (fila.sin_resultados / fila.total) * 100;
  const pctSinResultados = Math.round(pct * 10) / 10;

  res.json({
    total: fila.total,
    usuariosUnicos: fila.usuarios_unicos,
    sinResultados: fila.sin_resultados,
    pctSinResultados,
    topQueries: topQueriesRes.rows.map(r => ({
      qNormalizada: r.q_normalizada as string,
      veces: r.veces as number,
      usuarios: r.usuarios as number,
    })),
    topSinResultados: topSinResultadosRes.rows.map(r => ({
      qNormalizada: r.q_normalizada as string,
      veces: r.veces as number,
      usuarios: r.usuarios as number,
    })),
  });
});

/**
 * GET /api/admin/eventos/agregados — métricas de eventos_navegacion (clics
 * sobre resultados + tiempo de permanencia) en un rango de fechas. La métrica
 * PRINCIPAL es topQueryNorma: dwell por par (q_normalizada, fuente_id) — a
 * qué norma entra la gente según la búsqueda y cuánto se queda leyendo.
 * Dwell siempre en MEDIANA (percentile_cont), nunca promedio: una pestaña
 * olvidada (cap 30 min) arruinaría un promedio. queriesSinClics cruza con
 * busquedas_log y es APROXIMADO: la caché edge de Cloudflare subcuenta las
 * búsquedas que no llegan al origen (el beacon de click siempre llega).
 */
routerAdmin.get("/eventos/agregados", async (req, res) => {
  const filtros = construirFiltros(req, res, false);
  if (!filtros) return;
  const { where, params } = filtros;
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const andFechas = where.length ? ` AND ${where.join(" AND ")}` : "";

  const [totalesRes, topNormasRes, topQueryNormaRes, distribucionRes, sinClicsRes] =
    await Promise.all([
      pool.query(
        `SELECT count(*) FILTER (WHERE tipo = 'click')::int AS clicks,
                count(*) FILTER (WHERE tipo = 'dwell')::int AS dwells,
                count(DISTINCT ip_hash)::int AS usuarios_unicos
         FROM eventos_navegacion ${whereSql}`,
        params
      ),
      pool.query(
        `SELECT e.fuente_id, l.titulo, l.numero_ley, l.tipo_norma,
                count(*) FILTER (WHERE e.tipo = 'click')::int AS clicks,
                count(DISTINCT e.ip_hash) FILTER (WHERE e.tipo = 'click')::int AS usuarios,
                (percentile_cont(0.5) WITHIN GROUP (ORDER BY e.dwell_ms)
                   FILTER (WHERE e.tipo = 'dwell'))::int AS dwell_mediana_ms,
                count(*) FILTER (WHERE e.tipo = 'dwell')::int AS dwell_muestras
         FROM eventos_navegacion e
         LEFT JOIN leyes l ON l.fuente_id = e.fuente_id
         ${whereSql}
         GROUP BY e.fuente_id, l.titulo, l.numero_ley, l.tipo_norma
         ORDER BY clicks DESC, dwell_muestras DESC
         LIMIT 20`,
        params
      ),
      pool.query(
        `SELECT e.q_normalizada, e.fuente_id, l.titulo,
                count(*) FILTER (WHERE e.tipo = 'click')::int AS clicks,
                round(avg(e.posicion) FILTER (WHERE e.tipo = 'click')::numeric, 1)::float
                  AS posicion_promedio,
                (percentile_cont(0.5) WITHIN GROUP (ORDER BY e.dwell_ms)
                   FILTER (WHERE e.tipo = 'dwell'))::int AS dwell_mediana_ms,
                count(*) FILTER (WHERE e.tipo = 'dwell')::int AS dwell_muestras
         FROM eventos_navegacion e
         LEFT JOIN leyes l ON l.fuente_id = e.fuente_id
         ${whereSql ? `${whereSql} AND e.q_normalizada <> ''` : `WHERE e.q_normalizada <> ''`}
         GROUP BY e.q_normalizada, e.fuente_id, l.titulo
         ORDER BY clicks DESC, dwell_muestras DESC
         LIMIT 20`,
        params
      ),
      pool.query(
        `SELECT count(*) FILTER (WHERE dwell_ms < 10000)::int AS menos10s,
                count(*) FILTER (WHERE dwell_ms >= 10000 AND dwell_ms < 60000)::int AS de10a60s,
                count(*) FILTER (WHERE dwell_ms >= 60000 AND dwell_ms < 300000)::int AS de1a5min,
                count(*) FILTER (WHERE dwell_ms >= 300000)::int AS mas5min
         FROM eventos_navegacion
         ${whereSql ? `${whereSql} AND tipo = 'dwell'` : `WHERE tipo = 'dwell'`}`,
        params
      ),
      // Queries CON resultados (total > 0) que jamás recibieron un click:
      // hubo resultados y nadie confió en ninguno — peor señal que "sin
      // resultados". El filtro de fechas aplica al log de búsquedas; el
      // NOT EXISTS mira todo el historial de eventos a propósito (un click
      // viejo ya prueba que la query no está rota).
      pool.query(
        `SELECT b.q_normalizada, count(*)::int AS busquedas
         FROM busquedas_log b
         WHERE b.total > 0 AND b.q_normalizada <> ''${andFechas}
           AND NOT EXISTS (
             SELECT 1 FROM eventos_navegacion e
             WHERE e.tipo = 'click' AND e.q_normalizada = b.q_normalizada
           )
         GROUP BY b.q_normalizada
         ORDER BY busquedas DESC
         LIMIT 20`,
        params
      ),
    ]);

  const totales = totalesRes.rows[0] as { clicks: number; dwells: number; usuarios_unicos: number };

  res.json({
    totales: {
      clicks: totales.clicks,
      dwells: totales.dwells,
      usuariosUnicos: totales.usuarios_unicos,
    },
    topNormas: topNormasRes.rows.map(r => ({
      fuenteId: r.fuente_id as string,
      titulo: (r.titulo as string | null) ?? null,
      numeroLey: (r.numero_ley as number | null) ?? null,
      tipoNorma: (r.tipo_norma as string | null) ?? null,
      clicks: r.clicks as number,
      usuarios: r.usuarios as number,
      dwellMedianaMs: (r.dwell_mediana_ms as number | null) ?? null,
      dwellMuestras: r.dwell_muestras as number,
    })),
    topQueryNorma: topQueryNormaRes.rows.map(r => ({
      qNormalizada: r.q_normalizada as string,
      fuenteId: r.fuente_id as string,
      titulo: (r.titulo as string | null) ?? null,
      clicks: r.clicks as number,
      posicionPromedio: (r.posicion_promedio as number | null) ?? null,
      dwellMedianaMs: (r.dwell_mediana_ms as number | null) ?? null,
      dwellMuestras: r.dwell_muestras as number,
    })),
    distribucionDwell: {
      menos10s: distribucionRes.rows[0].menos10s as number,
      de10a60s: distribucionRes.rows[0].de10a60s as number,
      de1a5min: distribucionRes.rows[0].de1a5min as number,
      mas5min: distribucionRes.rows[0].mas5min as number,
    },
    queriesSinClics: sinClicsRes.rows.map(r => ({
      qNormalizada: r.q_normalizada as string,
      busquedas: r.busquedas as number,
    })),
  });
});

const ESTADOS_FEEDBACK_VALIDOS = ["pendiente", "aprobada", "rechazada"] as const;

/**
 * GET /api/admin/feedback?estado=&page=&pageSize= — moderación de propuestas
 * de feedback (feedback_relevancia, ver docs/decisiones-busqueda.md): lista
 * paginada, más votadas primero (votos DESC, ultima_vez DESC). Sin `estado`
 * lista todas. Cada fila trae metadata de la norma (JOIN leyes) y `busquedas`
 * (cuántas veces se buscó esa q_normalizada en busquedas_log) como señal
 * para decidir aprobar/rechazar.
 */
routerAdmin.get("/feedback", async (req, res) => {
  const { page, pageSize } = parsePaginacionAdmin(req.query);
  const offset = (page - 1) * pageSize;
  const params: unknown[] = [];
  let whereSql = "";

  if (req.query.estado !== undefined) {
    const estado = String(req.query.estado);
    if (!ESTADOS_FEEDBACK_VALIDOS.includes(estado as (typeof ESTADOS_FEEDBACK_VALIDOS)[number])) {
      res.status(400).json({ error: `Parámetro estado inválido (usar: ${ESTADOS_FEEDBACK_VALIDOS.join("|")})` });
      return;
    }
    params.push(estado);
    whereSql = `WHERE fr.estado = $${params.length}`;
  }

  const [filasRes, totalRes] = await Promise.all([
    pool.query(
      `SELECT fr.id, fr.q, fr.q_normalizada, fr.fuente_id, fr.articulo_id, fr.votos, fr.estado,
              fr.primera_vez, fr.ultima_vez,
              l.titulo, l.numero_ley, l.tipo_norma, l.anio_norma,
              (SELECT count(*)::int FROM busquedas_log bl WHERE bl.q_normalizada = fr.q_normalizada) AS busquedas
       FROM feedback_relevancia fr
       JOIN leyes l ON l.fuente_id = fr.fuente_id
       ${whereSql}
       ORDER BY fr.votos DESC, fr.ultima_vez DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, pageSize, offset]
    ),
    pool.query(`SELECT count(*)::int AS total FROM feedback_relevancia fr ${whereSql}`, params),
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

/** Valida que :id sea un entero positivo; responde 400 y devuelve null si no. */
function parseIdFeedback(req: express.Request, res: express.Response): number | null {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: "id inválido (entero positivo)" });
    return null;
  }
  return id;
}

/**
 * POST /api/admin/feedback/:id/aprobar — aprueba una propuesta: a partir de
 * ahora boostea el ranking (buscarFactoresAprobados en server.ts). Idempotente
 * y reversible (puede aprobar una ya rechazada). 404 si no existe el id.
 */
routerAdmin.post("/feedback/:id/aprobar", async (req, res) => {
  const id = parseIdFeedback(req, res);
  if (id === null) return;
  const r = await pool.query<{ estado: string }>(
    `UPDATE feedback_relevancia SET estado = 'aprobada' WHERE id = $1 RETURNING estado`,
    [id]
  );
  if (r.rows.length === 0) {
    res.status(404).json({ error: "No existe esa propuesta" });
    return;
  }
  res.json({ ok: true, estado: r.rows[0].estado });
});

const TERMINO_MAX = 60;
const SINONIMOS_MAX = 10;

/**
 * Valida y normaliza un término del diccionario: lowercase, trim, sin
 * comillas (comillasTsquery igual las quita, pero mejor no guardarlas),
 * 2..TERMINO_MAX caracteres. Devuelve null si no sirve.
 */
function normalizarTermino(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const t = raw.trim().toLowerCase().replace(/'/g, "");
  return t.length >= 2 && t.length <= TERMINO_MAX ? t : null;
}

/**
 * GET /api/admin/sinonimos — diccionario completo (es chico, sin paginar),
 * ordenado alfabéticamente. La tabla se siembra desde el mapa hardcodeado
 * de busqueda.ts en el primer arranque (ver sinonimos-db.ts).
 */
routerAdmin.get("/sinonimos", async (_req, res) => {
  const { rows } = await pool.query(
    `SELECT termino, sinonimos, actualizado FROM sinonimos ORDER BY termino`
  );
  res.json({ data: rows });
});

/**
 * PUT /api/admin/sinonimos/:termino — crea o reemplaza la entrada (upsert)
 * con body { sinonimos: string[] } (1..10, cada uno 2..60 chars). Tras
 * escribir, recarga el diccionario en memoria del buscador (mismo proceso).
 */
routerAdmin.put("/sinonimos/:termino", async (req, res) => {
  const termino = normalizarTermino(req.params.termino);
  if (!termino) {
    res.status(400).json({ error: `Término inválido (2..${TERMINO_MAX} caracteres)` });
    return;
  }
  const crudos = (req.body as { sinonimos?: unknown })?.sinonimos;
  if (!Array.isArray(crudos) || crudos.length === 0 || crudos.length > SINONIMOS_MAX) {
    res.status(400).json({ error: `Body inválido: se espera { sinonimos: string[] } con 1..${SINONIMOS_MAX} entradas` });
    return;
  }
  const sinonimos = [...new Set(crudos.map(normalizarTermino))].filter((s): s is string => s !== null && s !== termino);
  if (sinonimos.length === 0) {
    res.status(400).json({ error: "Ningún sinónimo válido (2..60 caracteres, distinto del término)" });
    return;
  }
  await pool.query(
    `INSERT INTO sinonimos (termino, sinonimos) VALUES ($1, $2)
     ON CONFLICT (termino) DO UPDATE SET sinonimos = EXCLUDED.sinonimos, actualizado = now()`,
    [termino, sinonimos]
  );
  await recargarSinonimos();
  res.json({ ok: true, termino, sinonimos });
});

/**
 * DELETE /api/admin/sinonimos/:termino — elimina la entrada y recarga el
 * diccionario en memoria. 404 si no existe.
 */
routerAdmin.delete("/sinonimos/:termino", async (req, res) => {
  const termino = normalizarTermino(req.params.termino);
  if (!termino) {
    res.status(400).json({ error: `Término inválido (2..${TERMINO_MAX} caracteres)` });
    return;
  }
  const r = await pool.query(`DELETE FROM sinonimos WHERE termino = $1`, [termino]);
  if (r.rowCount === 0) {
    res.status(404).json({ error: "No existe ese término" });
    return;
  }
  await recargarSinonimos();
  res.json({ ok: true, termino });
});

/**
 * GET /api/admin/alias — diccionario completo de alias de leyes (apodo→
 * numero_ley o apodo→fuente_id, es chico, sin paginar), ordenado
 * alfabéticamente. La tabla se siembra desde el mapa hardcodeado de
 * migrations.ts en el primer arranque (ver alias-leyes-db.ts).
 */
routerAdmin.get("/alias", async (_req, res) => {
  const { rows } = await pool.query(
    `SELECT termino, numero_ley, fuente_id, actualizado FROM alias_leyes ORDER BY termino`
  );
  res.json({ data: rows });
});

/**
 * PUT /api/admin/alias/:termino — crea o reemplaza la entrada (upsert) con
 * body { numeroLey: number } O { fuenteId: string } (nunca los dos, ni
 * ninguno — mismo CHECK que la tabla). numeroLey exige un entero positivo
 * con una ley existente de ese número; fuenteId exige una norma existente
 * con ese fuente_id (pensado para los códigos, que no tienen numero_ley) —
 * evita alias muertos por typo en cualquiera de los dos casos. Tras
 * escribir, recarga el diccionario en memoria del buscador (mismo proceso).
 */
routerAdmin.put("/alias/:termino", async (req, res) => {
  const termino = normalizarTermino(req.params.termino);
  if (!termino) {
    res.status(400).json({ error: `Término inválido (2..${TERMINO_MAX} caracteres)` });
    return;
  }
  const body = req.body as { numeroLey?: unknown; fuenteId?: unknown };
  const trajoNumeroLey = body?.numeroLey !== undefined;
  const trajoFuenteId = body?.fuenteId !== undefined;
  if (trajoNumeroLey === trajoFuenteId) {
    res.status(400).json({ error: "Body inválido: se espera exactamente uno de { numeroLey } o { fuenteId }" });
    return;
  }
  if (trajoNumeroLey) {
    const numeroLey = body.numeroLey;
    if (typeof numeroLey !== "number" || !Number.isInteger(numeroLey) || numeroLey <= 0) {
      res.status(400).json({ error: "Body inválido: se espera { numeroLey: number } (entero positivo)" });
      return;
    }
    const existe = await pool.query(
      `SELECT 1 FROM leyes WHERE numero_ley = $1 AND tipo_norma = 'ley'`,
      [numeroLey]
    );
    if (existe.rowCount === 0) {
      res.status(400).json({ error: `No existe la ley ${numeroLey}` });
      return;
    }
    await pool.query(
      `INSERT INTO alias_leyes (termino, numero_ley, fuente_id) VALUES ($1, $2, NULL)
       ON CONFLICT (termino) DO UPDATE SET numero_ley = EXCLUDED.numero_ley, fuente_id = NULL, actualizado = now()`,
      [termino, numeroLey]
    );
    await recargarAliasLeyes();
    res.json({ ok: true, termino, numeroLey });
    return;
  }
  const fuenteId = body.fuenteId;
  if (typeof fuenteId !== "string" || fuenteId.trim().length === 0) {
    res.status(400).json({ error: "Body inválido: se espera { fuenteId: string } no vacío" });
    return;
  }
  const existe = await pool.query(`SELECT 1 FROM leyes WHERE fuente_id = $1`, [fuenteId]);
  if (existe.rowCount === 0) {
    res.status(404).json({ error: `No existe una norma con fuente_id ${fuenteId}` });
    return;
  }
  await pool.query(
    `INSERT INTO alias_leyes (termino, numero_ley, fuente_id) VALUES ($1, NULL, $2)
     ON CONFLICT (termino) DO UPDATE SET numero_ley = NULL, fuente_id = EXCLUDED.fuente_id, actualizado = now()`,
    [termino, fuenteId]
  );
  await recargarAliasLeyes();
  res.json({ ok: true, termino, fuenteId });
});

/**
 * DELETE /api/admin/alias/:termino — elimina la entrada y recarga el
 * diccionario en memoria. 404 si no existe.
 */
routerAdmin.delete("/alias/:termino", async (req, res) => {
  const termino = normalizarTermino(req.params.termino);
  if (!termino) {
    res.status(400).json({ error: `Término inválido (2..${TERMINO_MAX} caracteres)` });
    return;
  }
  const r = await pool.query(`DELETE FROM alias_leyes WHERE termino = $1`, [termino]);
  if (r.rowCount === 0) {
    res.status(404).json({ error: "No existe ese término" });
    return;
  }
  await recargarAliasLeyes();
  res.json({ ok: true, termino });
});

/**
 * POST /api/admin/feedback/:id/rechazar — rechaza una propuesta: deja (o
 * mantiene) de boostear el ranking. Idempotente y reversible (puede rechazar
 * una ya aprobada). 404 si no existe el id.
 */
routerAdmin.post("/feedback/:id/rechazar", async (req, res) => {
  const id = parseIdFeedback(req, res);
  if (id === null) return;
  const r = await pool.query<{ estado: string }>(
    `UPDATE feedback_relevancia SET estado = 'rechazada' WHERE id = $1 RETURNING estado`,
    [id]
  );
  if (r.rows.length === 0) {
    res.status(404).json({ error: "No existe esa propuesta" });
    return;
  }
  res.json({ ok: true, estado: r.rows[0].estado });
});

const ESTADOS_SUGERENCIAS_VALIDOS = ["pendiente", "aprobada", "rechazada"] as const;

/**
 * GET /api/admin/sugerencias?estado=&page=&pageSize= — moderación de
 * sugerencias de reformulación de query (sugerencias_query, minadas por
 * --sugerencias/--sugerencias-llm, ver sugerencias.ts): lista paginada, más
 * gente primero (personas DESC, primera_vez ASC). Sin `estado` lista todas.
 */
routerAdmin.get("/sugerencias", async (req, res) => {
  const { page, pageSize } = parsePaginacionAdmin(req.query);
  const offset = (page - 1) * pageSize;
  const params: unknown[] = [];
  let whereSql = "";

  if (req.query.estado !== undefined) {
    const estado = String(req.query.estado);
    if (!ESTADOS_SUGERENCIAS_VALIDOS.includes(estado as (typeof ESTADOS_SUGERENCIAS_VALIDOS)[number])) {
      res.status(400).json({ error: `Parámetro estado inválido (usar: ${ESTADOS_SUGERENCIAS_VALIDOS.join("|")})` });
      return;
    }
    params.push(estado);
    whereSql = `WHERE estado = $${params.length}`;
  }

  const [filasRes, totalRes] = await Promise.all([
    pool.query(
      `SELECT id, q_normalizada, q_ejemplo, sugerencia, origen, estado, personas, evidencia, primera_vez, actualizado
       FROM sugerencias_query
       ${whereSql}
       ORDER BY personas DESC, primera_vez ASC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, pageSize, offset]
    ),
    pool.query(`SELECT count(*)::int AS total FROM sugerencias_query ${whereSql}`, params),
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
 * PUT /api/admin/sugerencias/:qNormalizada — crea o reemplaza a mano una
 * sugerencia (upsert) con body { sugerencia: string, estado? }, siempre
 * `origen = 'manual'`. `estado` es opcional: sin él, una fila nueva nace
 * 'pendiente' y una existente conserva el estado que tenía. Tras escribir,
 * recarga el mapa en memoria del buscador (mismo proceso).
 */
routerAdmin.put("/sugerencias/:qNormalizada", async (req, res) => {
  const qCruda = req.params.qNormalizada.trim();
  if (!qCruda) {
    res.status(400).json({ error: "q_normalizada inválida (no puede ser vacía)" });
    return;
  }
  // La clave se NORMALIZA acá aunque el parámetro se llame qNormalizada: el
  // lookup de query-time busca por normalizarParaFeedback(q), así que una
  // fila guardada con el texto crudo ("echar a un empleado") nunca se
  // dispararía — quedaría cargada y muerta, sin ningún error visible.
  // Normalizar es idempotente, así que mandar la clave ya normalizada
  // (como hace el panel) sigue funcionando igual.
  const qNormalizada = normalizarParaFeedback(qCruda);
  if (!qNormalizada) {
    // Vacía = la query era solo un identificador ("ley 19.889"): esas nunca
    // reciben sugerencia (principio 3), así que la fila sería inalcanzable.
    res.status(400).json({
      error: "Esa consulta no tiene texto conceptual (es solo un identificador): no admite sugerencia",
    });
    return;
  }
  const body = req.body as { sugerencia?: unknown; estado?: unknown };
  const sugerencia = typeof body?.sugerencia === "string" ? body.sugerencia.trim() : "";
  if (!sugerencia) {
    res.status(400).json({ error: "Body inválido: se espera { sugerencia: string } no vacío" });
    return;
  }
  let estado: string | null = null;
  if (body?.estado !== undefined) {
    estado = String(body.estado);
    if (!ESTADOS_SUGERENCIAS_VALIDOS.includes(estado as (typeof ESTADOS_SUGERENCIAS_VALIDOS)[number])) {
      res.status(400).json({ error: `Parámetro estado inválido (usar: ${ESTADOS_SUGERENCIAS_VALIDOS.join("|")})` });
      return;
    }
  }
  const { rows } = await pool.query(
    `INSERT INTO sugerencias_query (q_normalizada, q_ejemplo, sugerencia, origen, estado)
     VALUES ($1, $4, $2, 'manual', COALESCE($3, 'pendiente'))
     ON CONFLICT (q_normalizada) DO UPDATE
        SET sugerencia = EXCLUDED.sugerencia,
            origen      = 'manual',
            estado      = COALESCE($3, sugerencias_query.estado),
            actualizado = now()
     RETURNING id, q_normalizada, q_ejemplo, sugerencia, origen, estado, personas, evidencia, primera_vez, actualizado`,
    [qNormalizada, sugerencia, estado, qCruda]
  );
  await recargarSugerencias();
  res.json({ ok: true, sugerencia: rows[0] });
});

/** Valida que :id sea un entero positivo; responde 400 y devuelve null si no. */
function parseIdSugerencia(req: express.Request, res: express.Response): number | null {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: "id inválido (entero positivo)" });
    return null;
  }
  return id;
}

/**
 * POST /api/admin/sugerencias/:id/aprobar — aprueba una sugerencia: a partir
 * de ahora el buscador la ofrece ("probá con: ..."). Idempotente y
 * reversible (puede aprobar una ya rechazada). 404 si no existe el id. Tras
 * mutar, recarga el mapa en memoria del buscador.
 */
routerAdmin.post("/sugerencias/:id/aprobar", async (req, res) => {
  const id = parseIdSugerencia(req, res);
  if (id === null) return;
  const r = await pool.query<{ estado: string }>(
    `UPDATE sugerencias_query SET estado = 'aprobada', actualizado = now() WHERE id = $1 RETURNING estado`,
    [id]
  );
  if (r.rows.length === 0) {
    res.status(404).json({ error: "No existe esa sugerencia" });
    return;
  }
  await recargarSugerencias();
  res.json({ ok: true, estado: r.rows[0].estado });
});

/**
 * POST /api/admin/sugerencias/:id/rechazar — rechaza una sugerencia: deja
 * (o mantiene) de ofrecerse. Es la lápida que evita que la minería vuelva a
 * proponer lo mismo (ver el ON CONFLICT de proponerSugerencia en
 * sugerencias.ts) — la baja normal de una sugerencia pasa por acá, NO por el
 * DELETE de abajo. Idempotente y reversible (puede rechazar una ya
 * aprobada). 404 si no existe el id. Tras mutar, recarga el mapa en memoria
 * del buscador.
 */
routerAdmin.post("/sugerencias/:id/rechazar", async (req, res) => {
  const id = parseIdSugerencia(req, res);
  if (id === null) return;
  const r = await pool.query<{ estado: string }>(
    `UPDATE sugerencias_query SET estado = 'rechazada', actualizado = now() WHERE id = $1 RETURNING estado`,
    [id]
  );
  if (r.rows.length === 0) {
    res.status(404).json({ error: "No existe esa sugerencia" });
    return;
  }
  await recargarSugerencias();
  res.json({ ok: true, estado: r.rows[0].estado });
});

/**
 * ── Destacados ────────────────────────────────────────────
 * La norma que un moderador eligió como respuesta de una consulta. A
 * diferencia de sugerencias/feedback, acá no hay flujo de propuestas: toda
 * fila nace curada, así que la baja es un `activo=false` (o un DELETE) y no
 * un estado de tres valores. Ver destacados-db.ts para el disparo semántico.
 */

/**
 * GET /api/admin/destacados?page=&pageSize= — lista paginada, más nuevos
 * primero. Trae el título de la norma para que el panel no tenga que
 * resolver el fuente_id por su cuenta.
 */
routerAdmin.get("/destacados", async (req, res) => {
  const { page, pageSize } = parsePaginacionAdmin(req.query);
  const offset = (page - 1) * pageSize;
  const [filasRes, totalRes] = await Promise.all([
    pool.query(
      `SELECT d.id, d.q_normalizada, d.q_ejemplo, d.fuente_id, d.nota, d.activo,
              d.creado, d.actualizado,
              (d.q_embedding IS NOT NULL) AS tiene_embedding,
              l.titulo, l.tipo_norma, l.numero_ley, l.anio_norma
       FROM destacados d
       JOIN leyes l ON l.fuente_id = d.fuente_id
       ORDER BY d.creado DESC
       LIMIT $1 OFFSET $2`,
      [pageSize, offset]
    ),
    pool.query(`SELECT count(*)::int AS total FROM destacados`),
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
 * PUT /api/admin/destacados/:qNormalizada — crea o reemplaza (upsert) el
 * destacado de una consulta. Body: { fuenteId: string, nota?: string,
 * activo?: boolean }.
 *
 * La clave se NORMALIZA acá aunque el parámetro se llame qNormalizada (mismo
 * criterio que el PUT de sugerencias): query-time busca por
 * normalizarParaFeedback(q), así que una fila guardada con el texto crudo
 * quedaría cargada y muerta. El texto crudo se conserva en q_ejemplo, que es
 * lo que ve el moderador.
 *
 * El embedding se calcula server-side sobre la clave normalizada, igual que
 * el de feedback: es lo que permite que una PARÁFRASIS dispare este mismo
 * destacado. Si pgvector no está operativo se guarda igual y el destacado
 * funciona solo por match exacto (degradación, no error).
 */
routerAdmin.put("/destacados/:qNormalizada", async (req, res) => {
  const qCruda = req.params.qNormalizada.trim();
  if (!qCruda) {
    res.status(400).json({ error: "q_normalizada inválida (no puede ser vacía)" });
    return;
  }
  const qNormalizada = normalizarParaFeedback(qCruda);
  if (!qNormalizada) {
    res.status(400).json({
      error: "Esa consulta no tiene texto conceptual (es solo un identificador): no admite destacado",
    });
    return;
  }

  const body = req.body as { fuenteId?: unknown; nota?: unknown; activo?: unknown };
  const fuenteId = typeof body?.fuenteId === "string" ? body.fuenteId.trim() : "";
  if (!fuenteId) {
    res.status(400).json({ error: "Body inválido: se espera { fuenteId: string } no vacío" });
    return;
  }
  const existe = await pool.query(`SELECT 1 FROM leyes WHERE fuente_id = $1`, [fuenteId]);
  if (existe.rowCount === 0) {
    res.status(404).json({ error: `No existe una norma con fuente_id ${fuenteId}` });
    return;
  }
  const nota = typeof body?.nota === "string" && body.nota.trim() ? body.nota.trim() : null;
  const activo = body?.activo === undefined ? true : Boolean(body.activo);

  let qEmbedding: number[] | null = null;
  if (await semanticaDisponible()) {
    try {
      qEmbedding = await embeberConsulta(qNormalizada);
    } catch (e) {
      console.warn(`⚠ No se pudo embeber la query del destacado: ${(e as Error).message}`);
    }
  }

  const { rows } = await pool.query(
    `INSERT INTO destacados (q_normalizada, q_ejemplo, fuente_id, nota, activo, q_embedding)
     VALUES ($1, $2, $3, $4, $5, $6::vector)
     ON CONFLICT (q_normalizada) DO UPDATE
        SET fuente_id   = EXCLUDED.fuente_id,
            nota        = EXCLUDED.nota,
            activo      = EXCLUDED.activo,
            q_embedding = COALESCE(EXCLUDED.q_embedding, destacados.q_embedding),
            actualizado = now()
     RETURNING id, q_normalizada, q_ejemplo, fuente_id, nota, activo, creado, actualizado`,
    [qNormalizada, qCruda, fuenteId, nota, activo, qEmbedding ? vectorALiteral(qEmbedding) : null]
  );
  invalidarCacheDestacados();
  res.json({ ok: true, destacado: rows[0] });
});

/**
 * DELETE /api/admin/destacados/:qNormalizada — elimina el destacado. 404 si
 * no existe. Para apagarlo sin perder la curación, usar el PUT con
 * `activo: false`.
 */
routerAdmin.delete("/destacados/:qNormalizada", async (req, res) => {
  const qNormalizada = normalizarParaFeedback(req.params.qNormalizada.trim());
  if (!qNormalizada) {
    res.status(400).json({ error: "q_normalizada inválida" });
    return;
  }
  const r = await pool.query(`DELETE FROM destacados WHERE q_normalizada = $1 RETURNING id`, [qNormalizada]);
  if (r.rows.length === 0) {
    res.status(404).json({ error: "No existe un destacado para esa consulta" });
    return;
  }
  invalidarCacheDestacados();
  res.json({ ok: true });
});
