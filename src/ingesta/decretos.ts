/**
 * decretos.ts
 * ──────────────────────────────────────────────────────────
 * Scraper de Decretos del Poder Ejecutivo desde IMPO
 * (impo.com.uy/bases/decretos/<numero>-<año>).
 *
 * A diferencia de las leyes, los decretos NO tienen un endpoint
 * JSON de listado (no los promulga el Parlamento), así que hay
 * que ENUMERARLOS: la numeración es por año, reiniciando en 1
 * (decreto 86 de 2025 → `86-2025`). El texto completo viene
 * inline en esa misma página — no hay un `Texto_Actualizado`
 * aparte como en leyes.
 *
 * Detección de existencia: el HTTP siempre devuelve 200. Un
 * decreto real trae `<title>Decreto N…`; uno inexistente o no
 * liberado públicamente cae en la página de login de IMPO con
 * `<title>Ingreso - IMPO`. Enumeramos número por número y
 * cortamos el año tras MAX_HUECOS faltantes consecutivos
 * (tolera huecos por decretos puntuales no publicados).
 *
 * Filosofía igual que el resto del scraper: se guarda el HTML
 * crudo (decodificado a UTF-8 — IMPO sirve ISO-8859-1); la
 * extracción a texto/artículos queda para la normalización.
 *
 * Resumible vía scraper_estado (scraper_nombre='decretos'):
 * los años marcados 'completado' se saltan salvo que se pase
 * --solo-año. Idempotente: upsert por fuente_id.
 * ──────────────────────────────────────────────────────────
 */

import { pool } from "../comun/db";
import { sleep as dormir, fetchWithTimeout } from "../comun/http";

export const SCRAPER_NOMBRE = "decretos";
export const AÑO_INICIO = 1985;
/** Faltantes consecutivos antes de dar por terminado un año. */
export const MAX_HUECOS = 20;
/** Cantidad de números que se prueban en paralelo por tanda. */
export const VENTANA = 8;
export const PAUSA_ENTRE_TANDAS_MS = 400;
export const MAX_REINTENTOS = 3;
export const BACKOFF_BASE_MS = 1000;

function urlDecreto(numero: number, anio: number): string {
  return `https://www.impo.com.uy/bases/decretos/${numero}-${anio}`;
}

function fuenteId(numero: number, anio: number): string {
  return `impo-decreto-${numero}-${anio}`;
}

interface Descarga {
  existe: boolean;
  html: string;
}

/**
 * Baja la página del decreto (ISO-8859-1 → UTF-8) y clasifica
 * si existe según el <title>: "Decreto N…" = real,
 * "Ingreso - IMPO" (u otro) = inexistente/no liberado.
 */
async function descargarDecreto(numero: number, anio: number): Promise<Descarga> {
  const url = urlDecreto(numero, anio);
  let ultimoError: unknown = null;

  for (let intento = 1; intento <= MAX_REINTENTOS; intento++) {
    try {
      const res = await fetchWithTimeout({ url, accept: "text/html" });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} ${res.statusText}`);
      }

      const buf = await res.arrayBuffer();
      const contentType = res.headers.get("content-type") ?? "";
      const charset = /charset=([^;]+)/i.exec(contentType)?.[1].trim() ?? "utf-8";
      let html: string;
      try {
        html = new TextDecoder(charset).decode(buf);
      } catch {
        html = new TextDecoder("utf-8").decode(buf);
      }

      const titulo = /<title>([^<]*)<\/title>/i.exec(html)?.[1] ?? "";
      return { existe: /decreto/i.test(titulo), html };
    } catch (err) {
      ultimoError = err;
      if (intento < MAX_REINTENTOS) {
        await dormir(BACKOFF_BASE_MS * Math.pow(2, intento - 1));
      }
    }
  }

  throw new Error(`Falló después de ${MAX_REINTENTOS} intentos: ${ultimoError}`);
}

async function guardarDecreto(
  numero: number,
  anio: number,
  estado: "completado" | "error",
  html: string | null,
  errorMsg: string | null
): Promise<void> {
  await pool.query(
    `
    INSERT INTO raw_impo_decretos (fuente_id, numero, anio, url, estado, html, error_msg)
    VALUES ($1, $2, $3, $4, $5, $6, $7)
    ON CONFLICT (fuente_id) DO UPDATE SET
      estado = EXCLUDED.estado,
      html = EXCLUDED.html,
      error_msg = EXCLUDED.error_msg,
      fecha_scraping = NOW()
    `,
    [fuenteId(numero, anio), numero, anio, urlDecreto(numero, anio), estado, html, errorMsg]
  );
}

/** Números ya guardados como 'completado' para un año (para saltarlos al reanudar). */
async function numerosCompletados(anio: number): Promise<Set<number>> {
  const r = await pool.query<{ numero: number }>(
    `SELECT numero FROM raw_impo_decretos WHERE anio = $1 AND estado = 'completado'`,
    [anio]
  );
  return new Set(r.rows.map(x => x.numero));
}

async function marcarAño(
  anio: number,
  estado: "completado" | "error",
  filas: number,
  errorMsg: string | null
): Promise<void> {
  await pool.query(
    `
    INSERT INTO scraper_estado (scraper_nombre, año, estado, filas, error_msg, ultima_corrida)
    VALUES ($1, $2, $3, $4, $5, NOW())
    ON CONFLICT (scraper_nombre, año) DO UPDATE SET
      estado = EXCLUDED.estado,
      filas = EXCLUDED.filas,
      error_msg = EXCLUDED.error_msg,
      ultima_corrida = NOW()
    `,
    [SCRAPER_NOMBRE, anio, estado, filas, errorMsg]
  );
}

async function añosCompletados(): Promise<Set<number>> {
  const r = await pool.query<{ año: number }>(
    `SELECT año FROM scraper_estado WHERE scraper_nombre = $1 AND estado = 'completado'`,
    [SCRAPER_NOMBRE]
  );
  return new Set(r.rows.map(x => x.año));
}

/**
 * Un año 'completado' normalmente se saltea en corridas futuras — pero el
 * año EN CURSO sigue produciendo decretos nuevos todo el año, así que jamás
 * se saltea (se re-escanea siempre; barato: numerosCompletados() saltea sin
 * red los números ya guardados, solo se prueban los nuevos + el cierre de
 * MAX_HUECOS). En enero también se re-escanea el año anterior, por si IMPO
 * publicó con retraso decretos de diciembre.
 */
export function debeSaltearAño(
  anio: number,
  añoActual: number,
  mesActual: number,
  completados: Set<number>
): boolean {
  if (!completados.has(anio)) return false;
  if (anio === añoActual) return false;
  const ENERO = 0;
  if (anio === añoActual - 1 && mesActual === ENERO) return false;
  return true;
}

/**
 * Procesa un año completo: enumera decretos 1,2,3… en tandas
 * concurrentes hasta acumular MAX_HUECOS faltantes consecutivos.
 * Devuelve cuántos decretos se guardaron.
 */
async function procesarAño(anio: number, dryRun: boolean): Promise<number> {
  const yaHechos = await numerosCompletados(anio);
  let guardados = 0;
  let huecosConsecutivos = 0;
  let numero = 1;

  while (huecosConsecutivos < MAX_HUECOS) {
    const tanda = Array.from({ length: VENTANA }, (_, k) => numero + k);
    numero += VENTANA;

    const resultados = await Promise.all(
      tanda.map(async n => {
        if (yaHechos.has(n)) return { n, estado: "saltado" as const };
        try {
          const { existe, html } = await descargarDecreto(n, anio);
          if (!existe) return { n, estado: "falta" as const };
          if (!dryRun) await guardarDecreto(n, anio, "completado", html, null);
          return { n, estado: "ok" as const, kb: html.length / 1024 };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (!dryRun) await guardarDecreto(n, anio, "error", null, msg);
          return { n, estado: "error" as const, msg };
        }
      })
    );

    // Recorremos en orden para contar huecos consecutivos correctamente.
    for (const r of resultados) {
      if (r.estado === "falta") {
        huecosConsecutivos++;
      } else {
        if (r.estado === "ok") {
          guardados++;
          console.log(`    ✓ decreto ${r.n}/${anio} (${r.kb.toFixed(1)} KB)`);
        } else if (r.estado === "error") {
          console.log(`    ✗ decreto ${r.n}/${anio}: ${r.msg}`);
        }
        // Un decreto saltado/existente/errado corta la racha de huecos.
        huecosConsecutivos = 0;
      }
      if (huecosConsecutivos >= MAX_HUECOS) break;
    }

    await dormir(PAUSA_ENTRE_TANDAS_MS);
  }

  return guardados;
}

interface DecretosOpts {
  dryRun: boolean;
  soloAño?: number;
}

export async function decretos(opts: DecretosOpts): Promise<number> {
  const { dryRun, soloAño } = opts;
  const ahora = new Date();
  const añoActual = ahora.getFullYear();
  const mesActual = ahora.getMonth();

  console.log("━".repeat(64));
  console.log("  Scraper IMPO - Decretos del Poder Ejecutivo");
  console.log("━".repeat(64));
  console.log(`  Modo:    ${dryRun ? "DRY RUN (no escribe en la base)" : "EXECUTE"}`);
  console.log(`  Ventana: ${VENTANA} en paralelo · corta tras ${MAX_HUECOS} huecos`);

  const años = soloAño
    ? [soloAño]
    : Array.from({ length: añoActual - AÑO_INICIO + 1 }, (_, k) => AÑO_INICIO + k);
  const completados = soloAño ? new Set<number>() : await añosCompletados();

  console.log(`  Años:    ${años[0]}–${años[años.length - 1]}${soloAño ? " (solo-año)" : ""}`);
  console.log("━".repeat(64));

  const t0 = Date.now();
  let totalGuardados = 0;

  for (const anio of años) {
    if (debeSaltearAño(anio, añoActual, mesActual, completados)) {
      console.log(`  ⊘ ${anio} ya completado, se salta.`);
      continue;
    }
    console.log(`  → Año ${anio}…`);
    try {
      const guardados = await procesarAño(anio, dryRun);
      totalGuardados += guardados;
      if (!dryRun) await marcarAño(anio, "completado", guardados, null);
      console.log(`    Año ${anio}: ${guardados} decretos guardados.`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!dryRun) await marcarAño(anio, "error", 0, msg);
      console.log(`    ✗ Año ${anio} falló: ${msg}`);
    }
  }

  const min = ((Date.now() - t0) / 60000).toFixed(1);
  console.log(`\n  Total guardados: ${totalGuardados} en ${min} min`);
  if (dryRun) {
    console.log(`\n  ℹ Esto fue un DRY RUN. No se escribió nada en la base.`);
  }

  return totalGuardados;
}
