/**
 * alias-leyes-db.ts
 * ──────────────────────────────────────────────────────────
 * Puente entre la tabla `alias_leyes` (editable desde el panel interno vía
 * /api/admin/alias) y el diccionario en memoria que usa interpretarQuery
 * (busqueda.ts, que sigue siendo puro — no sabe de la DB).
 *
 * La siembra desde el mapa hardcodeado vive en migrations.ts
 * (corre en todo arranque, garantizada en cualquier entorno) — este módulo
 * ya NO siembra nada, solo lee la tabla tal cual está y la vuelca en
 * memoria con setAliasLeyes(). Se llama al arrancar el server y tras cada
 * mutación admin. Si la carga falla por cualquier motivo, se avisa y el
 * buscador sigue con el mapa en memoria vigente — nunca es fatal.
 * ──────────────────────────────────────────────────────────
 */
import { pool } from "./db";
import { setAliasLeyes } from "../api/buscar/interpretar";

/** Lee la tabla completa y la vuelca en memoria (numero_ley o fuente_id según cuál esté seteado). */
export async function recargarAliasLeyes(): Promise<void> {
  const { rows } = await pool.query<{ termino: string; numero_ley: number | null; fuente_id: string | null }>(
    `SELECT termino, numero_ley, fuente_id FROM alias_leyes`
  );
  setAliasLeyes(Object.fromEntries(rows.map(r => [r.termino, r.numero_ley ?? (r.fuente_id as string)])));
}

/** recargarAliasLeyes con degradación: warn en vez de romper el arranque. */
export async function recargarAliasLeyesSeguro(): Promise<void> {
  try {
    await recargarAliasLeyes();
  } catch (e) {
    console.warn(`⚠ No se pudo cargar la tabla alias_leyes (${(e as Error).message}). Se usa el diccionario en memoria.`);
  }
}
