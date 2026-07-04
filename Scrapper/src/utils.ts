/**
 * utils.ts
 * ──────────────────────────────────────────────────────────
 * Helpers compartidos: pausas, fetch con timeout, extracción
 * del fuente_id canónico y un logger mínimo.
 * ──────────────────────────────────────────────────────────
 */

export const USER_AGENT = "UruleyesBot/0.1 (+https://uruleyes.uy) scraper";

export type PayloadCrudo = Record<string, unknown>;

export function dormir(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export async function fetchConTimeout(url: string, timeoutMs = 30_000, accept = "application/json"): Promise<Response> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      headers: {
        "User-Agent": USER_AGENT,
        "Accept": accept,
      },
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timeout);
  }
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
