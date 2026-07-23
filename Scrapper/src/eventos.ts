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
 */

/** Cap del dwell: 30 min. Una pestaña olvidada es dato real, solo acotado. */
export const MAX_DWELL_MS = 1_800_000;

/** Nadie clickea más allá de la ventana FTS de candidatos (200). */
export const MAX_POSICION = 200;

const MAX_Q = 500; // mismo límite que POST /api/feedback
const MAX_FUENTE_ID = 100;
const RE_FUENTE_ID = /^[a-z0-9-]+$/; // parlamento-ley-N / impo-decreto-N-A

export interface EventoValidado {
  tipo: "click" | "dwell";
  q: string;
  endpoint: "leyes" | "articulos";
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

  if (b.tipo !== "click" && b.tipo !== "dwell") {
    return { ok: false, error: "tipo debe ser 'click' o 'dwell'" };
  }
  const tipo = b.tipo;

  if (b.endpoint !== "leyes" && b.endpoint !== "articulos") {
    return { ok: false, error: "endpoint debe ser 'leyes' o 'articulos'" };
  }
  const endpoint = b.endpoint;

  const q = typeof b.q === "string" ? b.q.trim() : "";
  if (!q || q.length > MAX_Q) {
    return { ok: false, error: `q es obligatoria (máx ${MAX_Q} caracteres)` };
  }

  const fuenteId = typeof b.fuenteId === "string" ? b.fuenteId.trim() : "";
  if (!fuenteId || fuenteId.length > MAX_FUENTE_ID || !RE_FUENTE_ID.test(fuenteId)) {
    return { ok: false, error: "fuenteId inválido" };
  }

  // articuloId y posicion solo tienen sentido en el click (el dwell es por
  // norma — el detalle no conoce el id numérico del artículo).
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
