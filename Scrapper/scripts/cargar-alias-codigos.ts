/**
 * cargar-alias-codigos.ts
 * ──────────────────────────────────────────────────────────
 * Carga en `alias_leyes` los alias de ALIAS_LEYES cuyo destino es un
 * fuente_id (los códigos). Existe porque la siembra automática de
 * alias-leyes-db.ts tiene la guarda `WHERE NOT EXISTS (SELECT 1 FROM
 * alias_leyes)`: solo siembra con la tabla COMPLETAMENTE vacía, y prod ya
 * tiene alias cargados desde hace meses (luc, código de educación…). Sin
 * este script los 27 alias de códigos no se insertan nunca y el feature
 * queda muerto EN SILENCIO — deploy verde, sin warning, y "codigo civil"
 * sigue devolviendo el Código Civil enterrado.
 *
 * La guarda NO se saca a propósito: el panel tiene DELETE /api/admin/alias/
 * :termino, y sin guarda un alias borrado a mano resucitaría en cada
 * reinicio del contenedor (los deploys reinician).
 *
 * Idempotente: se puede correr las veces que haga falta. Los alias con
 * destino numero_ley (la LUC y compañía) NO se tocan.
 *
 * Uso:
 *   npx tsx scripts/cargar-alias-codigos.ts              # dry-run (default)
 *   npx tsx scripts/cargar-alias-codigos.ts --ejecutar   # escribe de verdad
 *
 * Es dry-run por defecto A PROPÓSITO: está pensado para correrse contra
 * producción, así que escribir tiene que ser un acto explícito.
 * ──────────────────────────────────────────────────────────
 */
import { pool } from "../src/db.js";
import { ALIAS_LEYES } from "../src/busqueda.js";

const EJECUTAR = process.argv.includes("--ejecutar");

type Resultado = "insertado" | "actualizado" | "sin-cambios" | "norma-inexistente";

async function main() {
  // Solo los alias con destino fuente_id: los numéricos ya están en la tabla
  // y no son asunto de este script.
  const aCargar = Object.entries(ALIAS_LEYES).filter(
    (par): par is [string, string] => typeof par[1] === "string"
  );

  if (aCargar.length === 0) {
    console.log("No hay alias con destino fuente_id en ALIAS_LEYES. Nada que hacer.");
    return;
  }

  // La columna viaja en la misma migración que el resto del feature: si el
  // script corre ANTES del deploy, mejor un mensaje claro que un error de SQL.
  const col = await pool.query(
    `SELECT 1 FROM information_schema.columns
     WHERE table_name = 'alias_leyes' AND column_name = 'fuente_id'`
  );
  if (col.rowCount === 0) {
    console.error(
      "✗ La tabla alias_leyes todavía no tiene la columna fuente_id.\n" +
        "  Desplegá primero (las migraciones la agregan) y recién después corré esto."
    );
    process.exitCode = 1;
    return;
  }

  console.log(
    `${EJECUTAR ? "Cargando" : "DRY RUN —"} ${aCargar.length} alias de códigos` +
      `${EJECUTAR ? "" : " (nada se escribe; agregá --ejecutar)"}\n`
  );

  const conteo: Record<Resultado, number> = {
    insertado: 0,
    actualizado: 0,
    "sin-cambios": 0,
    "norma-inexistente": 0,
  };

  for (const [termino, fuenteId] of aCargar) {
    // Validar contra `leyes` evita meter alias muertos por un typo en el
    // fuente_id — el mismo criterio que aplica PUT /api/admin/alias.
    const existe = await pool.query(`SELECT 1 FROM leyes WHERE fuente_id = $1`, [fuenteId]);
    if (existe.rowCount === 0) {
      conteo["norma-inexistente"]++;
      console.log(`  ✗ ${termino.padEnd(42)} → ${fuenteId} (esa norma NO existe en leyes)`);
      continue;
    }

    const actual = await pool.query<{ numero_ley: number | null; fuente_id: string | null }>(
      `SELECT numero_ley, fuente_id FROM alias_leyes WHERE termino = $1`,
      [termino]
    );
    const fila = actual.rows[0];
    const estado: Resultado =
      fila === undefined
        ? "insertado"
        : fila.fuente_id === fuenteId && fila.numero_ley === null
          ? "sin-cambios"
          : "actualizado";

    if (EJECUTAR && estado !== "sin-cambios") {
      // numero_ley a NULL explícito: el CHECK alias_leyes_un_solo_destino
      // exige exactamente una de las dos columnas no nula, así que un alias
      // que antes apuntaba a una ley tiene que soltar ese destino.
      await pool.query(
        `INSERT INTO alias_leyes (termino, numero_ley, fuente_id) VALUES ($1, NULL, $2)
         ON CONFLICT (termino) DO UPDATE
           SET numero_ley = NULL, fuente_id = EXCLUDED.fuente_id, actualizado = now()`,
        [termino, fuenteId]
      );
    }

    conteo[estado]++;
    const marca = estado === "sin-cambios" ? "·" : EJECUTAR ? "✓" : "→";
    console.log(`  ${marca} ${termino.padEnd(42)} → ${fuenteId}  [${estado}]`);
  }

  console.log(
    `\nResumen: ${conteo.insertado} a insertar · ${conteo.actualizado} a actualizar · ` +
      `${conteo["sin-cambios"]} sin cambios · ${conteo["norma-inexistente"]} con norma inexistente`
  );

  if (!EJECUTAR) {
    console.log("\nDRY RUN: no se escribió nada. Volvé a correr con --ejecutar.");
  } else if (conteo["norma-inexistente"] > 0) {
    console.log(
      "\n⚠ Algunos alias se omitieron porque su norma no existe en esta base " +
        "(¿los códigos no están normalizados acá?)."
    );
  }
}

main()
  .catch(e => {
    console.error(`✗ ${(e as Error).message}`);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
