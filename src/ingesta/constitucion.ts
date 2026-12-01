/**
 * constitucion.ts
 * ──────────────────────────────────────────────────────────
 * Scraper de la Constitución de la República desde IMPO
 * (impo.com.uy/bases/constitucion/1967-1967) — texto vigente
 * de 1967 con las actualizaciones posteriores ya incorporadas
 * por IMPO (igual criterio que Texto_Actualizado en textos.ts).
 *
 * A diferencia de leyes/decretos, acá NO hay nada que enumerar:
 * es un único documento con URL fija, así que el scraper baja
 * una sola página y la guarda cruda en raw_impo_constitucion
 * (fuente_id fijo 'impo-constitucion-1967'). Mismo patrón que
 * el resto: HTML decodificado ISO-8859-1 -> UTF-8, upsert
 * idempotente, estado completado|error.
 *
 * La estructura del HTML es la misma que la ficha "actualizada"
 * de una ley (<a name="N"><h4>Artículo N</h4><pre>texto</pre>),
 * así que la normalización (ver normalizar.ts,
 * puentearConstitucionPendiente) reutiliza parsearHtmlImpo tal
 * cual, puenteando este documento a
 * raw_parlamento_leyes_promulgadas + raw_impo_textos_leyes con
 * _fuente: 'impo-constitucion', igual que se hace con decretos.
 * ──────────────────────────────────────────────────────────
 */

import { pool } from "../comun/db";
import { downloadHtml as descargarHtml } from "../comun/http";

export const FUENTE_ID = "impo-constitucion-1967";
export const URL_CONSTITUCION = "https://www.impo.com.uy/bases/constitucion/1967-1967";

async function guardarConstitucion(
  estado: "completado" | "error",
  html: string | null,
  errorMsg: string | null
): Promise<void> {
  await pool.query(
    `
    INSERT INTO raw_impo_constitucion (fuente_id, url, estado, html, error_msg)
    VALUES ($1, $2, $3, $4, $5)
    ON CONFLICT (fuente_id) DO UPDATE SET
      url = EXCLUDED.url,
      estado = EXCLUDED.estado,
      html = EXCLUDED.html,
      error_msg = EXCLUDED.error_msg,
      fecha_scraping = NOW()
    `,
    [FUENTE_ID, URL_CONSTITUCION, estado, html, errorMsg]
  );
}

interface ConstitucionOpts {
  dryRun: boolean;
}

export async function constitucion(opts: ConstitucionOpts): Promise<void> {
  const { dryRun } = opts;

  console.log("━".repeat(64));
  console.log("  Scraper IMPO - Constitución de la República");
  console.log("━".repeat(64));
  console.log(`  Modo: ${dryRun ? "DRY RUN (no escribe en la base)" : "EXECUTE"}`);
  console.log(`  URL:  ${URL_CONSTITUCION}`);
  console.log("━".repeat(64));

  try {
    const html = await descargarHtml(URL_CONSTITUCION);
    if (!dryRun) {
      await guardarConstitucion("completado", html, null);
    }
    console.log(`  ✓ Constitución descargada (${(html.length / 1024).toFixed(1)} KB)`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!dryRun) {
      await guardarConstitucion("error", null, msg);
    }
    console.log(`  ✗ Error descargando la Constitución: ${msg}`);
    throw err;
  }

  if (dryRun) {
    console.log(`\n  ℹ Esto fue un DRY RUN. No se escribió nada en la base.`);
  }
}
