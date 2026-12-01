/**
 * textos.ts
 * ──────────────────────────────────────────────────────────
 * Scraper del texto de las leyes desde IMPO (impo.com.uy),
 * usando la URL `Texto_Actualizado` que ya viene en el payload
 * de Leyes Promulgadas.
 *
 * Lógica en cadena: consulta qué leyes existen en
 * raw_parlamento_leyes_promulgadas pero NO tienen texto
 * completado en raw_impo_textos_leyes, y baja solo esas.
 * Las filas en estado 'error' se reintentan en la próxima
 * corrida (la cadena se auto-repara).
 *
 * Se guarda el HTML crudo (decodificado a UTF-8 — IMPO sirve
 * ISO-8859-1); la extracción del texto plano queda para la
 * etapa de normalización, igual que con el payload JSONB.
 *
 * Corre standalone (--textos, para el bulk inicial) o
 * encadenado automáticamente después de cada --diario.
 * ──────────────────────────────────────────────────────────
 */

import { pool } from "../comun/db";
import { sleep as dormir, downloadHtml as descargarHtml } from "../comun/http";

export const CONCURRENCIA = 3;
export const PAUSA_ENTRE_REQUESTS_MS = 500;

interface LeyPendiente {
  fuente_id: string;
  url: string;
}

/**
 * Devuelve las leyes con URL de texto que todavía no tienen
 * una fila 'completado' en raw_impo_textos_leyes. Incluye las
 * que quedaron en 'error' para reintentarlas.
 */
async function buscarPendientes(limite?: number): Promise<LeyPendiente[]> {
  const res = await pool.query<LeyPendiente>(
    `
    SELECT p.fuente_id, p.payload->>'Texto_Actualizado' AS url
    FROM raw_parlamento_leyes_promulgadas p
    LEFT JOIN raw_impo_textos_leyes t
      ON t.fuente_id = p.fuente_id AND t.estado = 'completado'
    WHERE t.fuente_id IS NULL
      AND COALESCE(p.payload->>'Texto_Actualizado', '') <> ''
    ORDER BY p.fuente_id
    ${limite ? "LIMIT $1" : ""}
    `,
    limite ? [limite] : []
  );
  return res.rows;
}

async function guardarTexto(
  fuenteId: string,
  url: string,
  estado: "completado" | "error",
  html: string | null,
  errorMsg: string | null
): Promise<void> {
  await pool.query(
    `
    INSERT INTO raw_impo_textos_leyes (fuente_id, url, estado, html, error_msg)
    VALUES ($1, $2, $3, $4, $5)
    ON CONFLICT (fuente_id) DO UPDATE SET
      url = EXCLUDED.url,
      estado = EXCLUDED.estado,
      html = EXCLUDED.html,
      error_msg = EXCLUDED.error_msg,
      fecha_scraping = NOW()
    `,
    [fuenteId, url, estado, html, errorMsg]
  );
}

interface TextosOpts {
  dryRun: boolean;
  limite?: number;
}

export async function textos(opts: TextosOpts): Promise<void> {
  const { dryRun, limite } = opts;

  console.log("━".repeat(64));
  console.log("  Scraper IMPO - Textos de Leyes");
  console.log("━".repeat(64));
  console.log(`  Modo:         ${dryRun ? "DRY RUN (no escribe en la base)" : "EXECUTE"}`);
  console.log(`  Concurrencia: ${CONCURRENCIA} workers`);

  const pendientes = await buscarPendientes(limite);
  console.log(`  Pendientes:   ${pendientes.length}${limite ? ` (limitado a ${limite})` : ""}`);
  console.log("━".repeat(64));

  if (pendientes.length === 0) {
    console.log("\n  ✓ No hay textos pendientes. Nada que hacer.");
    return;
  }

  const t0 = Date.now();
  let completados = 0;
  let errores = 0;
  let indice = 0;

  async function worker(): Promise<void> {
    while (true) {
      const i = indice++;
      if (i >= pendientes.length) return;
      const { fuente_id, url } = pendientes[i];

      try {
        const html = await descargarHtml(url);
        if (!dryRun) {
          await guardarTexto(fuente_id, url, "completado", html, null);
        }
        completados++;
        console.log(`  ✓ ${fuente_id} (${(html.length / 1024).toFixed(1)} KB) [${completados + errores}/${pendientes.length}]`);
      } catch (err) {
        errores++;
        const msg = err instanceof Error ? err.message : String(err);
        if (!dryRun) {
          await guardarTexto(fuente_id, url, "error", null, msg);
        }
        console.log(`  ✗ ${fuente_id}: ${msg}`);
      }

      await dormir(PAUSA_ENTRE_REQUESTS_MS);
    }
  }

  await Promise.all(Array.from({ length: CONCURRENCIA }, () => worker()));

  const segundos = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(`\n  Completados: ${completados}`);
  console.log(`  Errores:     ${errores}`);
  console.log(`  Tiempo:      ${segundos}s`);

  if (dryRun) {
    console.log(`\n  ℹ Esto fue un DRY RUN. No se escribió nada en la base.`);
  }
}
