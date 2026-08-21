/**
 * index.ts
 * ──────────────────────────────────────────────────────────
 * Entry point. Parsea flags de línea de comandos, corre las
 * migraciones (idempotentes) y despacha al modo correspondiente.
 *
 * Modos:
 *   --backfill (default)  itera año por año desde 1985
 *   --diario               ventana deslizante de 14 días; en la corrida
 *                          completa (sin --solo-novedades) además re-escanea
 *                          los decretos del año en curso, y al terminar
 *                          encadena --textos para bajar los textos que falten
 *   --textos               baja de IMPO el texto de las leyes que
 *                          aún no lo tienen (standalone)
 *   --textos-originales    baja de IMPO los documentos originales que
 *                          rellenan artículos derogados/sustituidos
 *                          ("(*)" en el texto actualizado); standalone
 *   --leyes-historicas     barrido número→año en IMPO para leyes pre-1985
 *                          (no están en el dataset del Parlamento); resumible
 *   --constitucion          baja la Constitución (documento único de IMPO,
 *                          no hay nada que enumerar); standalone, no se
 *                          encadena a --diario
 *   --sentencias           jurisprudencia desde la BJN (SCJ + Tribunales de
 *                          Apelaciones), enumerada mes a mes, resumible;
 *                          acepta --solo-mes=YYYY-MM y --limite=N
 *   --normalizar-sentencias  parsea raw_bjn_sentencias → sentencias +
 *                          sentencias_citas (incremental; --full reprocesa)
 *   --embeddings-sentencias  calcula embeddings de sentencias (chunkeadas,
 *                          modelo local, resumible)
 *   --reporte-sentencias    manda por mail el progreso acumulado del
 *                          backfill de jurisprudencia (fichas bajadas,
 *                          normalizadas, embebidas, meses); lo usa el
 *                          orquestador desatendido (scripts/sentencias-
 *                          backfill.sh) después de cada tanda
 *   --dry-run              no escribe en la base
 *   --solo-año=YYYY        limita el backfill/decretos a un solo año
 *   --solo-novedades       (con --diario) solo manda mail si hay leyes nuevas
 *   --solo-vacios          (con --normalizar) solo normas con algún artículo
 *                          "(*)" pendiente de rellenar con su texto original
 *   --solo-anexos          (con --normalizar) solo normas con anexo-reglamento
 *                          o de tratado/acuerdo internacional ya descargado en
 *                          raw_impo_textos_originales (fix BUG-anexos-no-
 *                          scrapeados.md §6 quater y §6 bis fase 2); reemplaza
 *                          al UPDATE manual de fecha_normalizacion
 *   --limite=N             (con --textos/--textos-originales/--leyes-historicas)
 *                          procesa a lo sumo N
 *   --sugerencias           mina sugerencias de reformulación de query desde
 *                          el log de búsquedas (pares reales); acepta
 *                          --dias=N, --min-personas=N y --dry-run
 *   --revisar               (con --sugerencias) NO mina: imprime en consola
 *                          las pendientes con su evidencia y un conteo de
 *                          las aprobadas. Es SOLO LECTURA: aprobar y rechazar
 *                          se hacen desde el panel interno, que además de
 *                          escribir recarga el mapa en memoria del server (el
 *                          CLI corre en otro proceso y no podría hacerlo).
 *   --sugerencias-llm       para las queries fallidas sin par real, pide
 *                          reescrituras a un modelo local (Ollama) con
 *                          few-shot de pares reales; acepta --dias=N,
 *                          --min-personas=N, --limite=N y --dry-run.
 *                          OJO: corre la minería completa primero (necesita
 *                          sus pares como ejemplos), así que además de las
 *                          candidatas del modelo ESCRIBE las de par_real —
 *                          equivale a correr --sugerencias y después esto.
 *   --incluir-sin-ancla     (con --sugerencias-llm) suma las queries que SÍ
 *                          trajeron resultados pero en las que nadie clickeó.
 *                          Apagado por default: desde el fragmento por
 *                          artículo mucha gente resuelve leyendo y no clickea,
 *                          así que "sin ancla" ya no significa "fracasó"
 * ──────────────────────────────────────────────────────────
 */

import { ejecutarMigraciones } from "../comun/migrations";
import { backfill } from "./backfill";
import { diario } from "./diario";
import { textos } from "./textos";
import { textosOriginales } from "./textos-originales";
import { decretos } from "./decretos";
import { constitucion } from "./constitucion";
import { leyesHistoricas } from "./leyes-historicas";
import { sentenciasBjn } from "./sentencias/bjn";
import { normalizarSentencias } from "./sentencias/normalizar";
import { enviarReporteSentencias } from "./sentencias/reporte";
import { resumenes, enviarReporteResumenes } from "./resumenes";
import { normalizar } from "./normalizar";
import { generarEmbeddings, generarEmbeddingsLeyes } from "../comun/embeddings/pool";
import { generarEmbeddingsSentencias } from "../comun/embeddings/sentencias";
import { minarSugerencias, listarPendientes, contarAprobadas } from "./sugerencias";
import { generarSugerenciasLlm } from "./sugerencias-llm";
import { pool } from "../comun/db";

async function main() {
  const args = process.argv.slice(2);

  const modoDiario = args.includes("--diario");
  const modoTextos = args.includes("--textos");
  const modoTextosOriginales = args.includes("--textos-originales");
  const modoDecretos = args.includes("--decretos");
  const modoConstitucion = args.includes("--constitucion");
  const modoLeyesHistoricas = args.includes("--leyes-historicas");
  const modoSentencias = args.includes("--sentencias");
  const modoNormalizarSentencias = args.includes("--normalizar-sentencias");
  const modoResumenes = args.includes("--resumenes");
  const modoNormalizar = args.includes("--normalizar");
  const modoEmbeddings = args.includes("--embeddings");
  const modoEmbeddingsSentencias = args.includes("--embeddings-sentencias");
  const modoReporteSentencias = args.includes("--reporte-sentencias");
  const modoSugerencias = args.includes("--sugerencias");
  const modoSugerenciasLlm = args.includes("--sugerencias-llm");
  const modoRevisar = args.includes("--revisar");
  const incluirSinAncla = args.includes("--incluir-sin-ancla");
  const full = args.includes("--full");
  const soloVacios = args.includes("--solo-vacios");
  const soloAnexos = args.includes("--solo-anexos");
  const dryRun = args.includes("--dry-run");
  const soloNovedades = args.includes("--solo-novedades");
  const argSoloAño = args.find(a => a.startsWith("--solo-año="));
  const soloAño = argSoloAño ? parseInt(argSoloAño.split("=")[1], 10) : undefined;
  const argLimite = args.find(a => a.startsWith("--limite="));
  const limite = argLimite ? parseInt(argLimite.split("=")[1], 10) : undefined;
  const argSoloMes = args.find(a => a.startsWith("--solo-mes="));
  const soloMes = argSoloMes ? argSoloMes.split("=")[1] : undefined;
  // --minutos=N: ventana de tiempo para --resumenes (modo ollama). El cron
  // nocturno lo usa para correr solo 00:00-07:00 y frenar solo.
  const argMinutos = args.find(a => a.startsWith("--minutos="));
  const maxMinutos = argMinutos ? parseInt(argMinutos.split("=")[1], 10) : undefined;
  const argDias = args.find(a => a.startsWith("--dias="));
  const dias = argDias ? parseInt(argDias.split("=")[1], 10) : undefined;
  const argMinPersonas = args.find(a => a.startsWith("--min-personas="));
  const minPersonas = argMinPersonas ? parseInt(argMinPersonas.split("=")[1], 10) : undefined;

  await ejecutarMigraciones();

  if (modoSugerenciasLlm) {
    const res = await minarSugerencias({ dias, minPersonas, dryRun });
    const resLlm = await generarSugerenciasLlm(res.fallidas, res.ejemplos, { limite, dryRun, incluirSinAncla });
    console.log(`\n🤖 LLM: ${resLlm.consultadas} consultadas, ${resLlm.propuestas} propuestas.`);
    console.log("   descartadas:", resLlm.descartadas);
  } else if (modoSugerencias) {
    if (modoRevisar) {
      const pendientes = await listarPendientes();
      console.log(`📋 ${pendientes.length} sugerencias pendientes:\n`);
      for (const p of pendientes) {
        console.log(`   "${p.q_ejemplo}" → "${p.sugerencia}"`);
        console.log(`      origen: ${p.origen} | personas: ${p.personas} | evidencia: ${JSON.stringify(p.evidencia)}`);
      }
      console.log(`\n✅ ${await contarAprobadas()} sugerencias aprobadas hoy en producción.`);
    } else {
      await minarSugerencias({ dias, minPersonas, dryRun });
    }
  } else if (modoEmbeddings) {
    await generarEmbeddings({ dryRun, limite });
  } else if (modoEmbeddingsSentencias) {
    await generarEmbeddingsSentencias({ dryRun, limite });
  } else if (modoReporteSentencias) {
    await enviarReporteSentencias();
  } else if (modoDecretos) {
    await decretos({ dryRun, soloAño });
  } else if (modoConstitucion) {
    await constitucion({ dryRun });
  } else if (modoLeyesHistoricas) {
    await leyesHistoricas({ dryRun, limite });
  } else if (modoNormalizarSentencias) {
    await normalizarSentencias({ dryRun, full, limite });
  } else if (modoSentencias) {
    await sentenciasBjn({ dryRun, soloMes, limite });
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
    await normalizar({ dryRun, limite, full, soloVacios, soloAnexos });
  } else if (modoTextosOriginales) {
    await textosOriginales({ dryRun, limite });
  } else if (modoTextos) {
    await textos({ dryRun, limite });
  } else if (modoDiario) {
    await diario({ dryRun, soloNovedades });
    // Cadena: después de actualizar el listado, bajamos los textos que falten
    // (los recién insertados, más cualquier hueco previo), normalizamos lo
    // nuevo a las tablas del buscador y embebemos sus artículos (e5 local,
    // liviano). NO se resumen acá: con el proveedor ollama, correr resúmenes
    // en cada corrida del cron (cada 2h) mantiene la CPU ocupada durante el
    // día. Los resúmenes (y sus embeddings de ley) los hace SOLO la corrida
    // nocturna --resumenes --minutos=420 (ventana 00:00-07:00), que procesa
    // todo lo pendiente incluidas las leyes nuevas del día.
    if (!dryRun) {
      // Decretos del año en curso: SOLO en la corrida completa (7am), no en
      // los chequeos intradía (--solo-novedades cada 2h) — a diferencia de
      // las leyes, los decretos no necesitan detección casi-en-tiempo-real,
      // y repetir el escaneo 7 veces/día contra IMPO no aporta nada. decretos()
      // re-escanea el año en curso siempre (ver debeSaltearAño en decretos.ts),
      // así que esto basta para que los decretos nuevos entren solos al
      // corpus sin correr --decretos a mano.
      if (!soloNovedades) {
        console.log("");
        await decretos({ dryRun, soloAño: new Date().getFullYear() });
      }
      console.log("");
      await textos({ dryRun });
      console.log("");
      await normalizar({ dryRun });
      console.log("");
      await generarEmbeddings({ dryRun });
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
