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
 *
 * Cada entrada de ALIAS_LEYES apunta a numero_ley (number) o fuente_id
 * (string) — la siembra inserta en la columna que corresponda según
 * `typeof valor`, nunca las dos a la vez (mismo CHECK que la tabla).
 * ──────────────────────────────────────────────────────────
 */
import { pool } from "./db";
import { ALIAS_LEYES, setAliasLeyes } from "./busqueda";

/** Siembra la tabla desde el mapa hardcodeado si está vacía, y carga todo a memoria. */
export async function recargarAliasLeyes(): Promise<void> {
  const terminos = Object.keys(ALIAS_LEYES);
  if (terminos.length > 0) {
    const numerosLey = terminos.map(t => {
      const v = ALIAS_LEYES[t];
      return typeof v === "number" ? v : null;
    });
    const fuenteIds = terminos.map(t => {
      const v = ALIAS_LEYES[t];
      return typeof v === "string" ? v : null;
    });
    await pool.query(
      `INSERT INTO alias_leyes (termino, numero_ley, fuente_id)
       SELECT * FROM unnest($1::text[], $2::int[], $3::text[])
       WHERE NOT EXISTS (SELECT 1 FROM alias_leyes)
       ON CONFLICT (termino) DO NOTHING`,
      [terminos, numerosLey, fuenteIds]
    );
  }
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
