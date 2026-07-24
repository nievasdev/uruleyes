/**
 * alias-leyes-db.ts
 * ──────────────────────────────────────────────────────────
 * Puente entre la tabla `alias_leyes` (editable desde el panel interno vía
 * /api/admin/alias) y el diccionario en memoria que usa interpretarQuery
 * (busqueda.ts, que sigue siendo puro — no sabe de la DB).
 *
 * Ciclo: al arrancar el server (y tras cada mutación admin) se llama
 * recargarAliasLeyes(): si la tabla está vacía se siembra desde el mapa
 * hardcodeado ALIAS_LEYES (que queda como semilla/fallback), y luego el
 * contenido completo se vuelca en memoria con setAliasLeyes(). Si la carga
 * falla por cualquier motivo, se avisa y el buscador sigue con el mapa
 * en memoria vigente — nunca es fatal.
 * ──────────────────────────────────────────────────────────
 */
import { pool } from "./db";
import { ALIAS_LEYES, setAliasLeyes } from "./busqueda";

/** Siembra la tabla desde el mapa hardcodeado si está vacía, y carga todo a memoria. */
export async function recargarAliasLeyes(): Promise<void> {
  await pool.query(
    `INSERT INTO alias_leyes (termino, numero_ley)
     SELECT key, value::int FROM jsonb_each_text($1::jsonb)
     WHERE NOT EXISTS (SELECT 1 FROM alias_leyes)
     ON CONFLICT (termino) DO NOTHING`,
    [JSON.stringify(ALIAS_LEYES)]
  );
  const { rows } = await pool.query<{ termino: string; numero_ley: number }>(
    `SELECT termino, numero_ley FROM alias_leyes`
  );
  setAliasLeyes(Object.fromEntries(rows.map(r => [r.termino, r.numero_ley])));
}

/** recargarAliasLeyes con degradación: warn en vez de romper el arranque. */
export async function recargarAliasLeyesSeguro(): Promise<void> {
  try {
    await recargarAliasLeyes();
  } catch (e) {
    console.warn(`⚠ No se pudo cargar la tabla alias_leyes (${(e as Error).message}). Se usa el diccionario en memoria.`);
  }
}
