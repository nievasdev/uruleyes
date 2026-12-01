/**
 * diario.ts
 * ──────────────────────────────────────────────────────────
 * Modo diario: pide los últimos N días (ventana deslizante con
 * solapamiento) y guarda las leyes con ON CONFLICT para
 * deduplicar contra lo que ya existe en la base.
 *
 * Pensado para correr como cron job diario. El solapamiento
 * (14 días) cubre el caso de que el Parlamento publique con
 * retraso una ley de hace varios días.
 * ──────────────────────────────────────────────────────────
 */

import { pool } from "../comun/db";
import { descargarRango } from "./scraper";
import { enviarMail } from "./mailer";
import { parliamentSourceId as extraerFuenteId, type RawPayload as PayloadCrudo } from "./parliament-source-id";

export const VENTANA_DIAS = 14;

function formatearFecha(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/**
 * Inserta/actualiza una fila y devuelve si fue un INSERT nuevo
 * (true) o un UPDATE sobre una fila existente (false).
 *
 * Usamos el truco `xmax = 0` de PostgreSQL: en un INSERT recién
 * hecho, xmax es 0; si la fila ya existía y se actualizó por el
 * ON CONFLICT, xmax queda distinto de 0.
 */
async function guardarFila(fuenteId: string, año: number, payload: PayloadCrudo): Promise<boolean> {
  const res = await pool.query<{ es_nueva: boolean }>(
    `
    INSERT INTO raw_parlamento_leyes_promulgadas
      (fuente_id, año_consultado, payload)
    VALUES ($1, $2, $3)
    ON CONFLICT (fuente_id) DO UPDATE SET
      payload = EXCLUDED.payload,
      fecha_scraping = NOW(),
      año_consultado = EXCLUDED.año_consultado
    RETURNING (xmax = 0) AS es_nueva
    `,
    [fuenteId, año, JSON.stringify(payload)]
  );
  return res.rows[0].es_nueva;
}

interface DiarioOpts {
  dryRun: boolean;
  soloNovedades?: boolean;
}

export async function diario(opts: DiarioOpts): Promise<void> {
  const { dryRun, soloNovedades = false } = opts;

  const hoy = new Date();
  const desdeFecha = new Date(hoy);
  desdeFecha.setDate(desdeFecha.getDate() - VENTANA_DIAS);

  const desde = formatearFecha(desdeFecha);
  const hasta = formatearFecha(hoy);
  const año = hoy.getFullYear();

  console.log("━".repeat(64));
  console.log("  Scraper Parlamento - Leyes Promulgadas (Diario)");
  console.log("━".repeat(64));
  console.log(`  Modo:    ${dryRun ? "DRY RUN (no escribe en la base)" : "EXECUTE"}`);
  console.log(`  Ventana: ${desde} → ${hasta} (${VENTANA_DIAS} días)`);
  console.log("━".repeat(64));

  const t0 = Date.now();
  const filas = await descargarRango(desde, hasta);
  const ms = Date.now() - t0;

  let nuevas = 0;
  let existentes = 0;
  let saltadas = 0;
  const leyesNuevas: PayloadCrudo[] = [];

  for (const payload of filas) {
    const fuenteId = extraerFuenteId(payload);
    if (!fuenteId) {
      saltadas++;
      continue;
    }

    if (dryRun) {
      continue;
    }

    const esNueva = await guardarFila(fuenteId, año, payload);
    if (esNueva) {
      nuevas++;
      leyesNuevas.push(payload);
    } else {
      existentes++;
    }
  }

  console.log(`\n  Filas recibidas:   ${filas.length} (${ms}ms)`);
  if (!dryRun) {
    console.log(`  Leyes nuevas:      ${nuevas}`);
    console.log(`  Ya existían:       ${existentes}`);
  }
  if (saltadas > 0) {
    console.log(`  Saltadas:          ${saltadas} (sin Numero_de_Ley)`);
  }

  if (dryRun) {
    console.log(`\n  ℹ Esto fue un DRY RUN. No se escribió nada en la base.`);
    return;
  }

  if (soloNovedades && nuevas === 0) {
    console.log(`\n  ℹ --solo-novedades: sin leyes nuevas, no se envía mail.`);
    return;
  }

  const asunto = nuevas > 0
    ? `Scraper Leyes Promulgadas — ${nuevas} nueva(s) (${desde} a ${hasta})`
    : `Scraper Leyes Promulgadas — resumen ${desde} a ${hasta} (sin novedades)`;

  await enviarMail(
    asunto,
    formatearResumenMail({ desde, hasta, total: filas.length, nuevas, existentes, saltadas, leyesNuevas })
  );
}

interface ResumenMail {
  desde: string;
  hasta: string;
  total: number;
  nuevas: number;
  existentes: number;
  saltadas: number;
  leyesNuevas: PayloadCrudo[];
}

function formatearResumenMail(r: ResumenMail): string {
  const lineas = [
    `Scraper Leyes Promulgadas (Parlamento) — resumen diario`,
    ``,
    `Ventana consultada: ${r.desde} → ${r.hasta}`,
    `Filas recibidas:    ${r.total}`,
    `Leyes nuevas:       ${r.nuevas}`,
    `Ya existían:        ${r.existentes}`,
    `Saltadas:           ${r.saltadas}`,
  ];

  if (r.leyesNuevas.length > 0) {
    lineas.push("", "Leyes nuevas:");
    for (const ley of r.leyesNuevas) {
      const numero = ley["Numero_de_Ley"] ?? "?";
      const titulo = ley["Titulo"] ?? "(sin título)";
      const fecha = ley["Fecha"] ?? "?";
      lineas.push(`  - Ley ${numero} (${fecha}): ${titulo}`);
    }
  }

  return lineas.join("\n");
}
