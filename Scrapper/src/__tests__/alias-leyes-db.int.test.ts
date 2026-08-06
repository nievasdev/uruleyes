/**
 * Test de INTEGRACIÓN de recargarAliasLeyes (src/alias-leyes-db.ts) y de la
 * siembra de alias_leyes (src/migrations.ts, sembrarAliasLeyes) contra un
 * Postgres real. Mismo patrón que los demás *.int.test.ts: se auto-saltea
 * sin TEST_DATABASE_URL, corre con vitest.int.config.ts.
 *
 * Cubre dos cosas separadas: la siembra desde ALIAS_LEYES vía
 * ejecutarMigraciones() (cada entrada en su columna, ON CONFLICT DO NOTHING
 * — no pisa ediciones a mano ni mata alias agregados aparte) y el puente
 * tabla -> memoria de recargarAliasLeyes() (ya no siembra nada, solo lee).
 *
 * ALIAS_LEYES se importa como un objeto (no una función) — busqueda.ts lo
 * exporta `export const`, así que la referencia es fija pero sus propiedades
 * SÍ se pueden mutar in-place; eso es lo que se usa acá para inyectar un
 * mapa de prueba sin tocar el mapa hardcodeado real ni necesitar vi.mock.
 */
import { describe, it, beforeAll, afterAll, expect } from "vitest";
import { pool } from "../db";
import { ejecutarMigraciones } from "../migrations";
import { recargarAliasLeyes } from "../alias-leyes-db";
import { ALIAS_LEYES } from "../busqueda";

const HAY_DB = !!process.env.TEST_DATABASE_URL;
const suite = HAY_DB ? describe : describe.skip;

// Snapshot del mapa hardcodeado real, para restaurarlo en afterAll (el
// runner corre con fileParallelism:false pero el estado del módulo
// busqueda.ts es global al proceso — otros *.int.test.ts dependen de que
// ALIAS_LEYES/el mapa en memoria queden como estaban).
const ALIAS_LEYES_ORIGINAL = { ...ALIAS_LEYES };

/** Mutación in-place: ALIAS_LEYES es `const` (referencia fija) pero sus
 * propiedades no son readonly, así que se puede vaciar y rellenar sin
 * reasignar el binding. */
function reemplazarAliasLeyes(mapa: Record<string, number | string>): void {
  for (const k of Object.keys(ALIAS_LEYES)) delete ALIAS_LEYES[k];
  Object.assign(ALIAS_LEYES, mapa);
}

suite("recargarAliasLeyes (alias-leyes-db.ts)", () => {
  beforeAll(async () => {
    await ejecutarMigraciones();
  });

  afterAll(async () => {
    reemplazarAliasLeyes(ALIAS_LEYES_ORIGINAL);
    // TRUNCATE + ejecutarMigraciones() (no solo recargarAliasLeyes, que ya
    // no siembra) para que la tabla quede repoblada con el mapa real, tal
    // como la esperan otros *.int.test.ts que corren después.
    await pool.query(`TRUNCATE alias_leyes`);
    await ejecutarMigraciones();
    await recargarAliasLeyes();
  });

  it("ejecutarMigraciones() siembra alias_leyes desde ALIAS_LEYES, cada entrada en SU columna", async () => {
    // ALIAS_LEYES real (no reemplazado): alcanza con verificar que después
    // de migrar, cada alias del mapa hardcodeado está en la tabla y respeta
    // el CHECK alias_leyes_un_solo_destino (nunca las dos columnas a la vez).
    const terminos = Object.keys(ALIAS_LEYES);
    expect(terminos.length).toBeGreaterThan(0);

    await ejecutarMigraciones();

    const { rows } = await pool.query<{ termino: string; numero_ley: number | null; fuente_id: string | null }>(
      `SELECT termino, numero_ley, fuente_id FROM alias_leyes WHERE termino = ANY($1::text[])`,
      [terminos]
    );
    expect(rows.length).toBe(terminos.length);
    for (const fila of rows) {
      const valorEsperado = ALIAS_LEYES[fila.termino];
      if (typeof valorEsperado === "number") {
        expect(fila.numero_ley).toBe(valorEsperado);
        expect(fila.fuente_id).toBeNull();
      } else {
        expect(fila.fuente_id).toBe(valorEsperado);
        expect(fila.numero_ley).toBeNull();
      }
    }
  });

  it("re-ejecutar las migraciones no pisa un alias de la lista base editado a mano", async () => {
    const [termino] = Object.keys(ALIAS_LEYES);
    // Lo edito a mano a un numero_ley distinto del hardcodeado.
    await pool.query(
      `UPDATE alias_leyes SET numero_ley = 99999, fuente_id = NULL WHERE termino = $1`,
      [termino]
    );

    await ejecutarMigraciones();

    const { rows } = await pool.query<{ numero_ley: number | null }>(
      `SELECT numero_ley FROM alias_leyes WHERE termino = $1`,
      [termino]
    );
    expect(rows[0].numero_ley).toBe(99999);
  });

  it("un alias agregado a mano que no está en ALIAS_LEYES sobrevive a re-migrar", async () => {
    await pool.query(
      `INSERT INTO alias_leyes (termino, numero_ley, fuente_id) VALUES ($1, $2, NULL)
       ON CONFLICT (termino) DO NOTHING`,
      ["termino agregado a mano test", 20000]
    );

    await ejecutarMigraciones();

    const { rows } = await pool.query(
      `SELECT termino FROM alias_leyes WHERE termino = $1`,
      ["termino agregado a mano test"]
    );
    expect(rows.length).toBe(1);

    await pool.query(`DELETE FROM alias_leyes WHERE termino = $1`, ["termino agregado a mano test"]);
  });

  it("carga a memoria: el mapa que arma setAliasLeyes tiene number para numero_ley y string para fuente_id", async () => {
    await pool.query(`TRUNCATE alias_leyes`);
    await pool.query(
      `INSERT INTO alias_leyes (termino, numero_ley, fuente_id) VALUES
         ($1, $2, NULL),
         ($3, NULL, $4)`,
      ["memoria numero test", 20000, "memoria fuente test", "impo-codigo-memoria-test"]
    );
    // Con la tabla no vacía, recargarAliasLeyes() no siembra (test anterior)
    // pero igual hace el SELECT completo y vuelca todo a memoria via
    // setAliasLeyes — eso es lo que se verifica acá, no la siembra.
    reemplazarAliasLeyes({});

    await recargarAliasLeyes();

    // setAliasLeyes es interno a busqueda.ts (compila los regex), así que
    // se verifica indirectamente vía interpretarQuery: el tipo de destino
    // determina la rama (numero_ley reescribe a "ley N", fuente_id se saca
    // del texto y queda en fuenteIdPromovido).
    const { interpretarQuery } = await import("../busqueda.js");
    const rNumero = await interpretarQuery("memoria numero test");
    expect(rNumero.numeroLey).toBe(20000);
    expect(rNumero.fuenteIdPromovido).toBeNull();

    const rFuente = await interpretarQuery("memoria fuente test");
    expect(rFuente.fuenteIdPromovido).toBe("impo-codigo-memoria-test");
    expect(rFuente.numeroLey).toBeNull();
  });
});
