/**
 * reporte-sentencias.ts
 * ──────────────────────────────────────────────────────────
 * Mail de progreso del backfill de jurisprudencia (~100k
 * sentencias, ~2.5-3 días corriendo DESATENDIDO). Mismo patrón
 * que enviarReporteResumenes (resumenes.ts): asunto legible
 * desde el celular sin abrir el mail, cuerpo como líneas
 * .join("\n"), ETA a partir del ritmo real observado.
 *
 * A diferencia de --resumenes (una corrida = una noche = un
 * ritmo conocido), acá el orquestador (scripts/sentencias-
 * backfill.sh) llama a este modo después de CADA tanda, así
 * que no hay una "corrida" con resultado propio que reportar:
 * se limita a fotografiar el estado ACUMULADO de las tablas.
 * ──────────────────────────────────────────────────────────
 */

import { pool } from "./db";
import { enviarMail } from "./mailer";
import { AÑO_INICIO } from "./sentencias-bjn-core";

interface EstadoConteo {
  estado: string;
  cantidad: number;
}

async function contarFichas(): Promise<{ completadas: number; error: number }> {
  const r = await pool.query<{ estado: string; cantidad: string }>(
    `SELECT estado, count(*) AS cantidad FROM raw_bjn_sentencias GROUP BY estado`
  );
  let completadas = 0;
  let error = 0;
  for (const fila of r.rows) {
    const n = parseInt(fila.cantidad, 10);
    if (fila.estado === "completado") completadas = n;
    else if (fila.estado === "error") error = n;
  }
  return { completadas, error };
}

async function contarNormalizadas(): Promise<number> {
  const r = await pool.query<{ cantidad: string }>(`SELECT count(*) AS cantidad FROM sentencias`);
  return parseInt(r.rows[0].cantidad, 10);
}

async function contarEmbebidas(): Promise<{ sentenciasEmbebidas: number; chunks: number }> {
  const r = await pool.query<{ sentencias_embebidas: string; chunks: string }>(
    `SELECT count(DISTINCT sentencia_id) AS sentencias_embebidas, count(*) AS chunks FROM sentencias_chunks`
  );
  return {
    sentenciasEmbebidas: parseInt(r.rows[0].sentencias_embebidas, 10),
    chunks: parseInt(r.rows[0].chunks, 10),
  };
}

async function contarMeses(): Promise<EstadoConteo[]> {
  const r = await pool.query<{ estado: string; cantidad: string }>(
    `SELECT estado, count(*) AS cantidad FROM scraper_estado WHERE scraper_nombre = 'sentencias-bjn' GROUP BY estado`
  );
  return r.rows.map(f => ({ estado: f.estado, cantidad: parseInt(f.cantidad, 10) }));
}

/**
 * Manda un mail con el estado acumulado del backfill de jurisprudencia:
 * cuántas fichas se bajaron/normalizaron/embebieron y en qué quedaron los
 * meses. Pensado para correr después de cada tanda del orquestador
 * (scripts/sentencias-backfill.sh), tanto en corridas normales como al
 * abortar por el circuit breaker — el mail es la única señal que tiene
 * el usuario mientras el proceso corre desatendido varios días.
 */
export async function enviarReporteSentencias(): Promise<void> {
  const [fichas, normalizadas, embebidas, meses] = await Promise.all([
    contarFichas(),
    contarNormalizadas(),
    contarEmbebidas(),
    contarMeses(),
  ]);

  const totalFichas = fichas.completadas + fichas.error;
  const pctBajado = totalFichas > 0 ? ((fichas.completadas / totalFichas) * 100).toFixed(0) : "0";
  const pctNormalizado =
    fichas.completadas > 0 ? ((normalizadas / fichas.completadas) * 100).toFixed(0) : "0";

  const mesesPorEstado = new Map(meses.map(m => [m.estado, m.cantidad]));
  const mesesCompletados = mesesPorEstado.get("completado") ?? 0;
  const mesesError = mesesPorEstado.get("error") ?? 0;
  const mesesVistos = mesesCompletados + mesesError;

  // Progreso REAL = meses completados sobre los meses que el backfill tiene
  // que recorrer (AÑO_INICIO..hoy), NO sobre los meses ya intentados: contra
  // los intentados el porcentaje daría ~100% desde la primera tanda y el
  // asunto del mail —lo único que se lee de un vistazo desde el celular—
  // no diría nada útil.
  const ahora = new Date();
  const mesesEsperados =
    (ahora.getFullYear() - AÑO_INICIO) * 12 + (ahora.getMonth() + 1);
  const pctMeses =
    mesesEsperados > 0 ? ((mesesCompletados / mesesEsperados) * 100).toFixed(0) : "0";

  const asunto =
    `Uruleyes · Jurisprudencia — ${fichas.completadas.toLocaleString("es-UY")} bajadas · ` +
    `${mesesCompletados}/${mesesEsperados} meses (${pctMeses}%)`;

  const cuerpo = [
    "Estado acumulado del backfill de jurisprudencia (BJN).",
    "",
    `Fichas bajadas: ${fichas.completadas} (${pctBajado}% de ${totalFichas} intentadas)` +
      (fichas.error ? ` · con error: ${fichas.error}` : ""),
    `Sentencias normalizadas: ${normalizadas} (${pctNormalizado}% de las bajadas).`,
    `Sentencias con embeddings: ${embebidas.sentenciasEmbebidas} (${embebidas.chunks} chunks).`,
    "",
    `Meses procesados: ${mesesCompletados} completados de ${mesesEsperados} (vistos: ${mesesVistos})` +
      (mesesError ? ` · en error: ${mesesError}` : "") + ".",
  ].join("\n");

  // El reporte se imprime SIEMPRE, además de mandarse por mail: el
  // orquestador corre bajo systemd, así que stdout queda en journald y el
  // progreso de una corrida de días sigue siendo auditable
  // (`journalctl -u uruleyes-sentencias`) aunque el SMTP esté mal
  // configurado o el proveedor rechace el login. Sin esto, un mail que
  // falla deja el backfill completamente a ciegas.
  console.log(`\n  ${asunto}`);
  console.log(cuerpo.split("\n").map(l => `  ${l}`).join("\n"));

  await enviarMail(asunto, cuerpo).catch(err => console.log(`  ⚠ Mail falló: ${err}`));
}
