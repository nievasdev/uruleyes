/**
 * scraper.ts
 * ──────────────────────────────────────────────────────────
 * Lógica de fetch al endpoint de Leyes Promulgadas del
 * Parlamento uruguayo. No hace ninguna transformación sobre
 * los datos: devuelve los payloads crudos tal como vienen.
 * ──────────────────────────────────────────────────────────
 */

import { sleep as dormir, fetchWithTimeout } from "../comun/http";
import type { RawPayload as PayloadCrudo } from "./parliament-source-id";

export const ENDPOINT = "https://parlamento.gub.uy/transparencia/datos-abiertos/leyes-promulgadas/json";

export const MAX_REINTENTOS = 3;
export const BACKOFF_BASE_MS = 1000;

// Desde ~2026-10-15 parlamento devuelve 403 a todo User-Agent que no sea de
// navegador (con el de Uruleyes da 403, con este da 200 — probado 2026-12-01).
// Solo se usa para parlamento: IMPO y la BJN siguen con USER_AGENT.
export const USER_AGENT_PARLAMENTO =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36";

const HTTP_DEMASIADOS_PEDIDOS = 429;

/** Respuesta HTTP no-ok, con el status para decidir si vale la pena reintentar. */
class ErrorHttp extends Error {
  constructor(readonly status: number, statusText: string) {
    super(`HTTP ${status} ${statusText}`.trim());
  }
}

/**
 * Un 4xx (salvo 429) es un rechazo, no una falla pasajera: reintentarlo no
 * cambia la respuesta y insistir es justo lo que hace un bot. 5xx, 429 y los
 * errores de red sí se reintentan.
 */
function esRechazo(err: unknown): boolean {
  return (
    err instanceof ErrorHttp &&
    err.status >= 400 &&
    err.status < 500 &&
    err.status !== HTTP_DEMASIADOS_PEDIDOS
  );
}

/**
 * Descarga las leyes promulgadas en el rango [desde, hasta]
 * (formato YYYY-MM-DD), con reintentos y backoff exponencial.
 * Devuelve el array de payloads crudos o lanza error después
 * de agotar los reintentos.
 */
export async function descargarRango(desde: string, hasta: string): Promise<PayloadCrudo[]> {
  const url = `${ENDPOINT}?Fechadesde=${desde}&Fechahasta=${hasta}`;

  let ultimoError: unknown = null;

  for (let intento = 1; intento <= MAX_REINTENTOS; intento++) {
    try {
      const res = await fetchWithTimeout({ url, userAgent: USER_AGENT_PARLAMENTO });

      if (!res.ok) {
        throw new ErrorHttp(res.status, res.statusText);
      }

      const raw = await res.text();
      const parsed = JSON.parse(raw);

      // Manejamos array directo y objeto con propiedad data
      if (Array.isArray(parsed)) {
        return parsed as PayloadCrudo[];
      }
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        "data" in parsed &&
        Array.isArray((parsed as { data: unknown }).data)
      ) {
        return (parsed as { data: PayloadCrudo[] }).data;
      }
      throw new Error("Shape inesperado del JSON");
    } catch (err) {
      if (esRechazo(err)) {
        throw new Error(`Parlamento rechazó el pedido (${err}), no se reintenta`);
      }
      ultimoError = err;
      if (intento < MAX_REINTENTOS) {
        const backoff = BACKOFF_BASE_MS * Math.pow(2, intento - 1);
        console.log(`      ⚠ Intento ${intento}/${MAX_REINTENTOS} falló: ${err}. Reintentando en ${backoff}ms...`);
        await dormir(backoff);
      }
    }
  }

  throw new Error(`Falló después de ${MAX_REINTENTOS} intentos: ${ultimoError}`);
}
