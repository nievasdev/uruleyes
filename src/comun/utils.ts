/**
 * utils.ts
 * ──────────────────────────────────────────────────────────
 * Helpers compartidos: pausas, fetch con timeout, extracción
 * del fuente_id canónico y un logger mínimo.
 * ──────────────────────────────────────────────────────────
 */

// OJO: el WAF de parlamento.gub.uy corta el stream HTTP/2 (NGHTTP2_PROTOCOL_ERROR)
// si el User-Agent contiene el token "bot", esté donde esté (bisectado 2026-08-25:
// se lleva puestos hasta a Googlebot y bingbot). No volver a meter "Bot" acá.
export const USER_AGENT = "Uruleyes/0.1 (+https://uruleyes.uy)";

export type PayloadCrudo = Record<string, unknown>;

export function dormir(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export async function fetchConTimeout(
  url: string,
  timeoutMs = 30_000,
  accept = "application/json",
  userAgent = USER_AGENT,
): Promise<Response> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      headers: {
        "User-Agent": userAgent,
        "Accept": accept,
      },
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timeout);
  }
}

export const MAX_REINTENTOS = 3;
export const BACKOFF_BASE_MS = 1000;

/**
 * Baja el HTML de una página de IMPO respetando el charset que declara
 * el servidor (ISO-8859-1) y decodificando a UTF-8, con reintentos y
 * backoff exponencial. Compartido por textos.ts y textos-originales.ts.
 */
export async function descargarHtml(url: string): Promise<string> {
  let ultimoError: unknown = null;

  for (let intento = 1; intento <= MAX_REINTENTOS; intento++) {
    try {
      const res = await fetchConTimeout(url, 30_000, "text/html");
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} ${res.statusText}`);
      }

      const buf = await res.arrayBuffer();
      const contentType = res.headers.get("content-type") ?? "";
      const charset = /charset=([^;]+)/i.exec(contentType)?.[1].trim() ?? "utf-8";

      try {
        return new TextDecoder(charset).decode(buf);
      } catch {
        return new TextDecoder("utf-8").decode(buf);
      }
    } catch (err) {
      ultimoError = err;
      if (intento < MAX_REINTENTOS) {
        const backoff = BACKOFF_BASE_MS * Math.pow(2, intento - 1);
        await dormir(backoff);
      }
    }
  }

  throw new Error(`Falló después de ${MAX_REINTENTOS} intentos: ${ultimoError}`);
}

/**
 * Construye el fuente_id canónico a partir del payload crudo.
 * Es la única transformación que hacemos sobre los datos antes
 * de guardarlos: la necesitamos como llave de deduplicación.
 */
export function extraerFuenteId(payload: PayloadCrudo): string | null {
  const numero = payload["Numero_de_Ley"];
  if (typeof numero === "string" && numero.trim().length > 0) {
    return `parlamento-ley-${numero.trim()}`;
  }
  if (typeof numero === "number" && !Number.isNaN(numero)) {
    return `parlamento-ley-${numero}`;
  }
  return null;
}

export function log(msg: string): void {
  console.log(msg);
}
