/**
 * index.ts
 * ──────────────────────────────────────────────────────────
 * Entry point. Parsea flags de línea de comandos, corre las
 * migraciones (idempotentes) y despacha al modo correspondiente.
 *
 * Modos:
 *   --backfill (default)  itera año por año desde 1985
 *   --diario               ventana deslizante de 14 días; al
 *                          terminar encadena --textos para bajar
 *                          los textos que falten
 *   --textos               baja de IMPO el texto de las leyes que
 *                          aún no lo tienen (standalone)
 *   --leyes-historicas     barrido número→año en IMPO para leyes pre-1985
 *                          (no están en el dataset del Parlamento); resumible
 *   --dry-run              no escribe en la base
 *   --solo-año=YYYY        limita el backfill/decretos a un solo año
 *   --solo-novedades       (con --diario) solo manda mail si hay leyes nuevas
 *   --limite=N             (con --textos/--leyes-historicas) procesa a lo sumo N
 * ──────────────────────────────────────────────────────────
 */

import { ejecutarMigraciones } from "./migrations";
import { backfill } from "./backfill";
import { diario } from "./diario";
import { textos } from "./textos";
import { decretos } from "./decretos";
import { leyesHistoricas } from "./leyes-historicas";
import { resumenes, enviarReporteResumenes } from "./resumenes";
import { normalizar } from "./normalizar";
import { generarEmbeddings, generarEmbeddingsLeyes } from "./embeddings";
import { pool } from "./db";

async function main() {
  const args = process.argv.slice(2);

  const modoDiario = args.includes("--diario");
  const modoTextos = args.includes("--textos");
  const modoDecretos = args.includes("--decretos");
  const modoLeyesHistoricas = args.includes("--leyes-historicas");
  const modoResumenes = args.includes("--resumenes");
  const modoNormalizar = args.includes("--normalizar");
  const modoEmbeddings = args.includes("--embeddings");
  const full = args.includes("--full");
  const dryRun = args.includes("--dry-run");
  const soloNovedades = args.includes("--solo-novedades");
  const argSoloAño = args.find(a => a.startsWith("--solo-año="));
  const soloAño = argSoloAño ? parseInt(argSoloAño.split("=")[1], 10) : undefined;
  const argLimite = args.find(a => a.startsWith("--limite="));
  const limite = argLimite ? parseInt(argLimite.split("=")[1], 10) : undefined;
  // --minutos=N: ventana de tiempo para --resumenes (modo ollama). El cron
  // nocturno lo usa para correr solo 00:00-07:00 y frenar solo.
  const argMinutos = args.find(a => a.startsWith("--minutos="));
  const maxMinutos = argMinutos ? parseInt(argMinutos.split("=")[1], 10) : undefined;

  await ejecutarMigraciones();

  if (modoEmbeddings) {
    await generarEmbeddings({ dryRun, limite });
  } else if (modoDecretos) {
    await decretos({ dryRun, soloAño });
  } else if (modoLeyesHistoricas) {
    await leyesHistoricas({ dryRun, limite });
  } else if (modoResumenes) {
    // Cadena nocturna: resumir con Gemini → embeber (vectorizar) los
    // resúmenes nuevos → avisar por mail. El mail va solo en corrida
    // completa (sin --limite), que es como lo invoca el cron; las
    // corridas de debug con --limite no mailean.
    const res = await resumenes({ dryRun, limite, maxMinutos });
    const embebidas = await generarEmbeddingsLeyes({ dryRun });
    // Reporte por mail al terminar la corrida nocturna completa (con o sin
    // ventana), tanto para Gemini como para la IA local. Las corridas de
    // debug con --limite no mailean.
    if (!dryRun && limite === undefined) {
      await enviarReporteResumenes(res, embebidas);
    }
  } else if (modoNormalizar) {
    await normalizar({ dryRun, limite, full });
  } else if (modoTextos) {
    await textos({ dryRun, limite });
  } else if (modoDiario) {
    await diario({ dryRun, soloNovedades });
    // Cadena: después de actualizar el listado, bajamos los textos
    // que falten (los recién insertados, más cualquier hueco previo),
    // normalizamos lo nuevo a las tablas del buscador y embebemos sus
    // artículos. Para las leyes nuevas también pedimos resumen a Gemini
    // y embebemos ese resumen (sin mail acá: el reporte lo manda el cron
    // nocturno de --resumenes). El tope diario + la parada por 429 de
    // resumenes() evitan reventar la cuota durante el día.
    if (!dryRun) {
      console.log("");
      await textos({ dryRun });
      console.log("");
      await normalizar({ dryRun });
      console.log("");
      await generarEmbeddings({ dryRun });
      console.log("");
      // Acotado: la cadena diaria solo resume las normas recién ingresadas
      // (no el backlog entero). Con ollama, un resumenes() sin tope intentaría
      // todo el corpus en cada corrida del cron.
      await resumenes({ dryRun, limite: 30 });
      await generarEmbeddingsLeyes({ dryRun });
    }
  } else {
    await backfill({ dryRun, soloAño });
  }
}

main()
  .catch(err => {
    console.error("\n❌ Error fatal:", err);
    process.exitCode = 1;
  })
  .finally(() => {
    void pool.end();
  });
