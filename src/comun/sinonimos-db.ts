/**
 * sinonimos-db.ts
 * ──────────────────────────────────────────────────────────
 * Puente entre la tabla `sinonimos` (editable desde el panel interno vía
 * /api/admin/sinonimos) y el diccionario en memoria que usa interpretarQuery
 * (busqueda.ts, que sigue siendo puro — no sabe de la DB).
 *
 * Ciclo: al arrancar el server (y tras cada mutación admin) se llama
 * recargarSinonimos(): si la tabla está vacía se siembra desde el mapa
 * hardcodeado SINONIMOS (que queda como semilla/fallback), y luego el
 * contenido completo se vuelca en memoria con setSinonimos(). Si la carga
 * falla por cualquier motivo, se avisa y el buscador sigue con el mapa
 * en memoria vigente — nunca es fatal.
 * ──────────────────────────────────────────────────────────
 */
import { pool } from "./db";
import { SINONIMOS, setSinonimos } from "../api/buscar/interpretar";

/** Siembra la tabla desde el mapa hardcodeado si está vacía, y carga todo a memoria. */
export async function recargarSinonimos(): Promise<void> {
  await pool.query(
    `INSERT INTO sinonimos (termino, sinonimos)
     SELECT key, ARRAY(SELECT jsonb_array_elements_text(value))
     FROM jsonb_each($1::jsonb)
     WHERE NOT EXISTS (SELECT 1 FROM sinonimos)
     ON CONFLICT (termino) DO NOTHING`,
    [JSON.stringify(SINONIMOS)]
  );
  const { rows } = await pool.query<{ termino: string; sinonimos: string[] }>(
    `SELECT termino, sinonimos FROM sinonimos`
  );
  setSinonimos(Object.fromEntries(rows.map(r => [r.termino, r.sinonimos])));
}

/** recargarSinonimos con degradación: warn en vez de romper el arranque. */
export async function recargarSinonimosSeguro(): Promise<void> {
  try {
    await recargarSinonimos();
  } catch (e) {
    console.warn(`⚠ No se pudo cargar la tabla sinonimos (${(e as Error).message}). Se usa el diccionario en memoria.`);
  }
}
