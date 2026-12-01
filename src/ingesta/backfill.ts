/**
 * backfill.ts
 * ──────────────────────────────────────────────────────────
 * Modo backfill: itera año por año desde AÑO_INICIO hasta el
 * año actual, descarga las leyes de cada año y las guarda en
 * raw_parlamento_leyes_promulgadas.
 *
 * Reanudable: antes de procesar un año, consulta scraper_estado
 * y si ya está 'completado' lo saltea (salvo que se pida un
 * año específico con --solo-año, en cuyo caso siempre se
 * reprocesa).
 *
 * Idempotente: el INSERT usa ON CONFLICT (fuente_id) DO UPDATE,
 * así que reprocesar un año no duplica filas.
 *
 * El dataset masivo del Parlamento solo cubre desde 1985: los
 * años 1935-1984 devuelven array vacío (confirmado empíricamente
 * en corridas anteriores), así que no perdemos tiempo pidiéndolos.
 * ──────────────────────────────────────────────────────────
 */

import { pool } from "../comun/db";
import { descargarRango } from "./scraper";
import { sleep as dormir } from "../comun/http";
import { parliamentSourceId as extraerFuenteId, type RawPayload as PayloadCrudo } from "./parliament-source-id";

export const SCRAPER_NOMBRE = "parlamento_leyes_promulgadas";
export const AÑO_INICIO = 1985;
export const AÑO_FIN = new Date().getFullYear();
// Pausa larga a propósito: parlamento bloquea a los clientes que no parecen
// navegador, y un backfill de 40 años seguidos es lo que más llama la atención.
export const PAUSA_ENTRE_REQUESTS_MS = 5000;

interface ResultadoAño {
  año: number;
  insertadas: number;
  saltadas: number;
  error?: string;
}

async function añoYaCompletado(año: number): Promise<boolean> {
  const res = await pool.query<{ estado: string }>(
    `SELECT estado FROM scraper_estado WHERE scraper_nombre = $1 AND año = $2`,
    [SCRAPER_NOMBRE, año]
  );
  return res.rows.length > 0 && res.rows[0].estado === "completado";
}

async function guardarFila(fuenteId: string, año: number, payload: PayloadCrudo): Promise<void> {
  await pool.query(
    `
    INSERT INTO raw_parlamento_leyes_promulgadas
      (fuente_id, año_consultado, payload)
    VALUES ($1, $2, $3)
    ON CONFLICT (fuente_id) DO UPDATE SET
      payload = EXCLUDED.payload,
      fecha_scraping = NOW(),
      año_consultado = EXCLUDED.año_consultado
    `,
    [fuenteId, año, JSON.stringify(payload)]
  );
}

async function guardarEstado(año: number, filas: number, error?: string): Promise<void> {
  await pool.query(
    `
    INSERT INTO scraper_estado
      (scraper_nombre, año, estado, filas, error_msg)
    VALUES ($1, $2, $3, $4, $5)
    ON CONFLICT (scraper_nombre, año) DO UPDATE SET
      estado = EXCLUDED.estado,
      filas = EXCLUDED.filas,
      error_msg = EXCLUDED.error_msg,
      ultima_corrida = NOW()
    `,
    [SCRAPER_NOMBRE, año, error ? "error" : "completado", filas, error ?? null]
  );
}

interface BackfillOpts {
  dryRun: boolean;
  soloAño?: number;
}

export async function backfill(opts: BackfillOpts): Promise<void> {
  const { dryRun, soloAño } = opts;

  console.log("━".repeat(64));
  console.log("  Scraper Parlamento - Leyes Promulgadas (Backfill)");
  console.log("━".repeat(64));
  console.log(`  Modo:        ${dryRun ? "DRY RUN (no escribe en la base)" : "EXECUTE"}`);
  console.log(`  Rango años:  ${soloAño ?? AÑO_INICIO} → ${soloAño ?? AÑO_FIN}`);
  console.log(`  Pausa:       ${PAUSA_ENTRE_REQUESTS_MS}ms entre requests`);
  console.log("━".repeat(64));

  const años: number[] = soloAño
    ? [soloAño]
    : Array.from({ length: AÑO_FIN - AÑO_INICIO + 1 }, (_, i) => AÑO_INICIO + i);

  const resultados: ResultadoAño[] = [];
  let totalInsertadas = 0;
  let totalErrores = 0;
  let totalSalteados = 0;

  for (const año of años) {
    // Reanudable: si ya está completado y no pidieron un año
    // específico, lo salteamos.
    if (!soloAño && !dryRun && (await añoYaCompletado(año))) {
      console.log(`  ${año}  ↷ ya completado, saltando`);
      totalSalteados++;
      continue;
    }

    process.stdout.write(`  ${año}  `);
    const t0 = Date.now();

    try {
      const filas = await descargarRango(`${año}-01-01`, `${año}-12-31`);
      const ms = Date.now() - t0;

      let insertadas = 0;
      let saltadas = 0;
      for (const payload of filas) {
        const fuenteId = extraerFuenteId(payload);
        if (!fuenteId) {
          saltadas++;
          continue;
        }
        if (!dryRun) {
          await guardarFila(fuenteId, año, payload);
        }
        insertadas++;
      }

      if (!dryRun) {
        await guardarEstado(año, insertadas);
      }

      const aviso = saltadas > 0 ? ` (${saltadas} saltadas sin Numero_de_Ley)` : "";
      console.log(`✓ ${insertadas.toString().padStart(4)} leyes en ${ms}ms${aviso}`);

      resultados.push({ año, insertadas, saltadas });
      totalInsertadas += insertadas;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      console.log(`✗ ERROR: ${errMsg}`);
      resultados.push({ año, insertadas: 0, saltadas: 0, error: errMsg });
      totalErrores++;

      if (!dryRun) {
        try {
          await guardarEstado(año, 0, errMsg);
        } catch {
          // Si falla guardar el estado, no abortamos el scraper
        }
      }
    }

    if (año !== años[años.length - 1]) {
      await dormir(PAUSA_ENTRE_REQUESTS_MS);
    }
  }

  console.log("\n" + "━".repeat(64));
  console.log("  RESUMEN");
  console.log("━".repeat(64));
  console.log(`  Años procesados: ${resultados.length}`);
  console.log(`  Años salteados:  ${totalSalteados} (ya completados)`);
  console.log(`  Años con error:  ${totalErrores}`);
  console.log(`  Total leyes:     ${totalInsertadas}`);

  if (totalErrores > 0) {
    console.log(`\n  Años con error (reintentar después con --solo-año):`);
    for (const r of resultados.filter(r => r.error)) {
      console.log(`    ${r.año}: ${r.error}`);
    }
  }

  if (dryRun) {
    console.log(`\n  ℹ Esto fue un DRY RUN. No se escribió nada en la base.`);
  }
}
