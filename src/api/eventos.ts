/**
 * Validación del payload de POST /api/eventos (beacon de analítica de
 * navegación post-búsqueda: clics sobre resultados y tiempo de permanencia).
 *
 * Función PURA, sin Express ni DB, para poder unit-testearla aislada (misma
 * convención que rate-limit.ts / ranking.ts). El endpoint es público (detrás
 * del client secret) y escribe en DB, así que se valida TODO antes de aceptar:
 * defensa en profundidad junto con los CHECK de la tabla eventos_navegacion.
 *
 * A diferencia de POST /api/feedback, acá NO se consulta la existencia de
 * fuente_id en `leyes`: esto es un log de alto volumen y no queremos una
 * query bloqueante por beacon — el formato estricto + rate limit acotan la
 * basura, y filas huérfanas simplemente no matchean en los JOINs del panel.
 * Tampoco se rechaza la query identificador-only ("ley 19889"): entrar a una
 * norma tras una búsqueda exacta es un evento válido (q_normalizada queda ''
 * y los agregados por query lo excluyen, igual que en busquedas_log).
 *
 * tipo='informe' (feature "Informe" del frontend: el abogado junta normas y
 * copia todo como texto plano) se registra al COPIAR, una fila POR NORMA
 * incluida — un POST por ítem, reusando este mismo beacon (sin endpoint
 * batch). A diferencia de click/dwell, acá q es la PREGUNTA que escribió el
 * abogado y puede venir VACÍA (copiar sin pregunta es válido). endpoint
 * también es 'informe': un artículo agregado desde el detalle de una norma
 * no viene de ningún endpoint de búsqueda, y no corresponde mentir con
 * 'leyes'/'articulos'. La granularidad útil es la norma, así que
 * articuloId/posicion/dwellMs no aplican y se RECHAZAN si vienen.
 */

import express from "express";
import { crearRateLimitPorIp } from "./middleware";

/** Cap del dwell: 30 min. Una pestaña olvidada es dato real, solo acotado. */
export const MAX_DWELL_MS = 1_800_000;

/** Nadie clickea más allá de la ventana FTS de candidatos (200). */
export const MAX_POSICION = 200;

const MAX_Q = 500; // mismo límite que POST /api/feedback
const MAX_FUENTE_ID = 100;
const RE_FUENTE_ID = /^[a-z0-9-]+$/; // parlamento-ley-N / impo-decreto-N-A

export interface EventoValidado {
  tipo: "click" | "dwell" | "informe";
  q: string;
  endpoint: "leyes" | "articulos" | "informe";
  fuenteId: string;
  articuloId: number | null;
  posicion: number | null;
  dwellMs: number | null;
}

export type ResultadoValidacion =
  | { ok: true; evento: EventoValidado }
  | { ok: false; error: string };

function esEnteroPositivo(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v > 0;
}

export function validarEvento(body: unknown): ResultadoValidacion {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return { ok: false, error: "Body inválido" };
  }
  const b = body as Record<string, unknown>;

  if (b.tipo !== "click" && b.tipo !== "dwell" && b.tipo !== "informe") {
    return { ok: false, error: "tipo debe ser 'click', 'dwell' o 'informe'" };
  }
  const tipo = b.tipo;

  if (b.endpoint !== "leyes" && b.endpoint !== "articulos" && b.endpoint !== "informe") {
    return { ok: false, error: "endpoint debe ser 'leyes', 'articulos' o 'informe'" };
  }
  const endpoint = b.endpoint;

  // tipo 'informe' y endpoint 'informe' se exigen mutuamente: el endpoint
  // 'informe' no es un endpoint de búsqueda (no corresponde en click/dwell)
  // y tipo 'informe' siempre viene de ahí (nunca de un resultado de
  // /api/buscar/*).
  if (tipo === "informe" && endpoint !== "informe") {
    return { ok: false, error: "tipo 'informe' requiere endpoint 'informe'" };
  }
  if (tipo !== "informe" && endpoint === "informe") {
    return { ok: false, error: "endpoint 'informe' requiere tipo 'informe'" };
  }

  // q es la pregunta que escribió el abogado en 'informe' y puede venir
  // vacía (copiar el informe sin escribir pregunta es válido); en
  // click/dwell sigue siendo obligatoria, como siempre.
  const qCruda = typeof b.q === "string" ? b.q.trim() : "";
  if (typeof b.q !== "string" && b.q !== undefined) {
    return { ok: false, error: `q inválida (máx ${MAX_Q} caracteres)` };
  }
  if (qCruda.length > MAX_Q) {
    return { ok: false, error: `q inválida (máx ${MAX_Q} caracteres)` };
  }
  if (tipo !== "informe" && !qCruda) {
    return { ok: false, error: `q es obligatoria (máx ${MAX_Q} caracteres)` };
  }
  const q = qCruda;

  const fuenteId = typeof b.fuenteId === "string" ? b.fuenteId.trim() : "";
  if (!fuenteId || fuenteId.length > MAX_FUENTE_ID || !RE_FUENTE_ID.test(fuenteId)) {
    return { ok: false, error: "fuenteId inválido" };
  }

  // articuloId y posicion solo tienen sentido en el click (el dwell es por
  // norma — el detalle no conoce el id numérico del artículo; el informe
  // también es por norma, no por artículo ni por posición en un resultado).
  let articuloId: number | null = null;
  if (b.articuloId !== undefined && b.articuloId !== null) {
    if (tipo !== "click") return { ok: false, error: "articuloId solo aplica a tipo 'click'" };
    if (!esEnteroPositivo(b.articuloId)) return { ok: false, error: "articuloId inválido" };
    articuloId = b.articuloId;
  }

  let posicion: number | null = null;
  if (b.posicion !== undefined && b.posicion !== null) {
    if (tipo !== "click") return { ok: false, error: "posicion solo aplica a tipo 'click'" };
    if (!esEnteroPositivo(b.posicion) || b.posicion > MAX_POSICION) {
      return { ok: false, error: `posicion inválida (1-${MAX_POSICION})` };
    }
    posicion = b.posicion;
  }

  let dwellMs: number | null = null;
  if (tipo === "dwell") {
    if (typeof b.dwellMs !== "number" || !Number.isInteger(b.dwellMs) || b.dwellMs < 0) {
      return { ok: false, error: "dwellMs es obligatorio en tipo 'dwell' (entero >= 0)" };
    }
    dwellMs = Math.min(b.dwellMs, MAX_DWELL_MS);
  } else if (b.dwellMs !== undefined && b.dwellMs !== null) {
    return { ok: false, error: "dwellMs solo aplica a tipo 'dwell'" };
  }

  return { ok: true, evento: { tipo, q, endpoint, fuenteId, articuloId, posicion, dwellMs } };
}

/**
 * Router de eventos.ts (Etapa 2 del refactor, ver PLAN-REFACTOR-BACKEND.md):
 * `GET /health` y `POST /api/eventos`, mudados tal cual desde server.ts —
 * mismo comportamiento, solo cambia de archivo. Montado en server.ts como
 * `app.use(routerEventos)` (rutas con path absoluto, no relativas a un
 * prefijo — a diferencia de admin.ts, acá /health no comparte prefijo con
 * /api/eventos). Molde: admin.ts.
 *
 * `registrarEvento` (server-comun.ts, que importa `db.ts`) se carga con
 * `import()` DINÁMICO en vez de un import estático de módulo: este archivo
 * también lo importa `eventos.test.ts` (unit, sin Postgres) para testear
 * `validarEvento` en aislado, y `pureza-unit.test.ts` exige que ningún test
 * unitario arrastre `db.ts` ni siquiera transitivamente (ver JSDoc de ese
 * test). El import dinámico no es visible para su análisis estático de
 * imports, y en producción se resuelve del module cache de Node (ya lo
 * cargaron los demás routers) — sin costo real.
 */
export const routerEventos = express.Router();

routerEventos.get("/health", (_req, res) => {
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
routerEventos.use("/api/eventos", crearRateLimitPorIp(MAX_EVENTOS_POR_MINUTO, 60_000));
routerEventos.post("/api/eventos", (req, res) => {
  const r = validarEvento(req.body);
  if (!r.ok) {
    res.status(400).json({ error: r.error });
    return;
  }
  res.status(204).end();
  import("./server-comun.js")
    .then(({ registrarEvento }) => registrarEvento(req, r.evento))
    .catch(err => console.warn(`⚠ No se pudo loguear el evento: ${(err as Error).message}`));
});
