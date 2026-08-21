/**
 * sugerencias-db.ts
 * ──────────────────────────────────────────────────────────
 * Puente entre la tabla `sugerencias_query` (poblada por --sugerencias /
 * --sugerencias-llm, moderada desde el panel interno vía
 * /api/admin/sugerencias) y el mapa en memoria que usa interpretarQuery
 * (busqueda.ts, que sigue siendo puro — no sabe de la DB).
 *
 * Mismo ciclo que sinonimos-db.ts y alias-leyes-db.ts: al arrancar el server
 * (y tras cada mutación admin) se llama recargarSugerencias() y el contenido
 * se vuelca en memoria con setSugerencias(). En query-time NO se consulta la
 * base: la búsqueda solo lee ese mapa.
 *
 * Dos diferencias con sinonimos-db.ts, las dos a propósito:
 *
 * 1. **Sin semilla.** No hay mapa hardcodeado del que sembrar: las
 *    sugerencias salen del log de búsquedas reales, no de una lista que
 *    escribimos nosotros. Una base nueva arranca sin ninguna.
 * 2. **Solo las aprobadas.** El WHERE por estado es la frontera entre lo que
 *    propuso la minería (o el modelo) y lo que un humano dejó salir a
 *    producción. Sacar ese filtro publicaría texto generado por un LLM sin
 *    revisar, que es exactamente lo que el diseño evita.
 * ──────────────────────────────────────────────────────────
 */
import { pool } from "./db";
import { setSugerencias } from "../api/buscar/interpretar";

/** Carga a memoria las sugerencias APROBADAS (q_normalizada → sugerencia). */
export async function recargarSugerencias(): Promise<void> {
  const { rows } = await pool.query<{ q_normalizada: string; sugerencia: string }>(
    `SELECT q_normalizada, sugerencia FROM sugerencias_query WHERE estado = 'aprobada'`
  );
  setSugerencias(Object.fromEntries(rows.map(r => [r.q_normalizada, r.sugerencia])));
}

/** recargarSugerencias con degradación: warn en vez de romper el arranque. */
export async function recargarSugerenciasSeguro(): Promise<void> {
  try {
    await recargarSugerencias();
  } catch (e) {
    console.warn(
      `⚠ No se pudo cargar la tabla sugerencias_query (${(e as Error).message}). El buscador no sugiere reformulaciones.`
    );
  }
}
