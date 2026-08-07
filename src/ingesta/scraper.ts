/**
 * scraper.ts
 * ──────────────────────────────────────────────────────────
 * Lógica de fetch al endpoint de Leyes Promulgadas del
 * Parlamento uruguayo. No hace ninguna transformación sobre
 * los datos: devuelve los payloads crudos tal como vienen.
 * ──────────────────────────────────────────────────────────
 */

import { dormir, fetchConTimeout, type PayloadCrudo } from "../comun/utils";

export const ENDPOINT = "https://parlamento.gub.uy/transparencia/datos-abiertos/leyes-promulgadas/json";

export const MAX_REINTENTOS = 3;
export const BACKOFF_BASE_MS = 1000;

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
      const res = await fetchConTimeout(url);

      if (!res.ok) {
        throw new Error(`HTTP ${res.status} ${res.statusText}`);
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
