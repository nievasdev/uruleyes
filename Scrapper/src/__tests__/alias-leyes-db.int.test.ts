/**
 * Test de INTEGRACIÓN de recargarAliasLeyes (src/alias-leyes-db.ts) contra un
 * Postgres real. Mismo patrón que los demás *.int.test.ts: se auto-saltea
 * sin TEST_DATABASE_URL, corre con vitest.int.config.ts.
 *
 * Cubre el puente tabla <-> memoria: siembra (solo si la tabla está vacía,
 * respetando la columna que corresponda según typeof), la guarda WHERE NOT
 * EXISTS (no revive alias borrados) y la carga a memoria (setAliasLeyes).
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
    await pool.query(`TRUNCATE alias_leyes`);
    await recargarAliasLeyes();
  });

  it("siembra mixta con la tabla vacía: cada entrada queda en SU columna (numero_ley o fuente_id) con la otra en NULL", async () => {
    await pool.query(`TRUNCATE alias_leyes`);
    reemplazarAliasLeyes({
      "termino numero test": 20000,
      "termino fuente test": "impo-codigo-alias-test",
    });

    await recargarAliasLeyes();

    const { rows } = await pool.query<{ termino: string; numero_ley: number | null; fuente_id: string | null }>(
      `SELECT termino, numero_ley, fuente_id FROM alias_leyes WHERE termino IN ($1, $2)`,
      ["termino numero test", "termino fuente test"]
    );
    const filaNumero = rows.find(r => r.termino === "termino numero test");
    const filaFuente = rows.find(r => r.termino === "termino fuente test");
    expect(filaNumero).toBeDefined();
    expect(filaNumero!.numero_ley).toBe(20000);
    expect(filaNumero!.fuente_id).toBeNull();
    expect(filaFuente).toBeDefined();
    expect(filaFuente!.numero_ley).toBeNull();
    expect(filaFuente!.fuente_id).toBe("impo-codigo-alias-test");
  });

  it("guarda WHERE NOT EXISTS: con la tabla NO vacía, recargarAliasLeyes() no inserta nada nuevo", async () => {
    // Intencional: evita que un alias borrado desde el panel resucite en
    // cada reinicio del server (la siembra desde ALIAS_LEYES solo corre
    // cuando la tabla está VACÍA, nunca "completa" los faltantes). Es
    // exactamente lo que hace que los 27 alias de códigos no se siembren
    // en prod, donde la tabla ya tiene filas (la LUC entre otras) —
    // decisión pendiente sobre cómo poblarlos, no es un bug a arreglar acá.
    await pool.query(`TRUNCATE alias_leyes`);
    await pool.query(
      `INSERT INTO alias_leyes (termino, numero_ley, fuente_id) VALUES ($1, $2, NULL)`,
      ["preexistente", 20000]
    );
    reemplazarAliasLeyes({
      "termino que no deberia entrar": "impo-codigo-no-deberia-entrar",
    });

    await recargarAliasLeyes();

    const { rows } = await pool.query(
      `SELECT termino FROM alias_leyes WHERE termino = $1`,
      ["termino que no deberia entrar"]
    );
    expect(rows.length).toBe(0);

    const total = await pool.query(`SELECT count(*)::int AS n FROM alias_leyes`);
    expect(total.rows[0].n).toBe(1);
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
