/**
 * leyes-historicas.ts
 * ──────────────────────────────────────────────────────────
 * Scraper de leyes PRE-1985 desde IMPO (impo.com.uy/bases/leyes/<numero>-<año>).
 *
 * La API del Parlamento (raw_parlamento_leyes_promulgadas, fuente del
 * listado de leyes 1985+) no cubre nada anterior a 1985 — confirmado
 * empíricamente (ver CLAUDE.md y ANALISIS-COBERTURA-SCRAPING.md).
 * Pero IMPO sirve esas leyes con el MISMO formato que los decretos: texto
 * completo inline, y detección de existencia por <title> (real → "Ley N°…",
 * inexistente → "Ingreso - IMPO", siempre HTTP 200).
 *
 * A diferencia de decretos, las leyes tienen un ÚNICO número global
 * creciente en el tiempo (Ley 1=1830, 13659=1968, 14219=1974, 15799=1986…),
 * pero la URL igual necesita el año, que no conocemos de antemano para
 * pre-1985. Por eso barremos con un PUNTERO DE AÑO que solo avanza, en
 * bloques de MAX_AÑOS_ADELANTE:
 *
 *   - Para cada número N (1, 2, 3… hasta el piso del dataset de Parlamento),
 *     se prueba `N-año`, `N-(año+1)`, … dentro del bloque actual.
 *   - Si se encuentra en `probeAño`, se guarda y el puntero pasa a `probeAño`
 *     (nunca retrocede: a mayor número, año igual o posterior).
 *   - Si no se encuentra en el bloque, se desliza al siguiente bloque
 *     (`año += MAX_AÑOS_ADELANTE`) y se reintenta el MISMO N — así un
 *     desfase inicial entre el puntero y el año real se autocorrige sin
 *     marcar números reales como inexistentes. Si se llega a AÑO_LIMITE
 *     sin encontrarlo, se marca 'no_existe' y el puntero queda donde estaba
 *     (para no perder números reales posteriores).
 *
 * Resumible: se reanuda desde MAX(numero)+1 de raw_impo_leyes_historicas,
 * retomando el año de esa última fila.
 *
 * Puente al pipeline existente: por cada ley encontrada se inserta una fila
 * SINTÉTICA en raw_parlamento_leyes_promulgadas (payload mínimo, fuente_id
 * `parlamento-ley-<numero>`) + el HTML en raw_impo_textos_leyes — así
 * --normalizar / --embeddings / --resumenes la procesan SIN CAMBIOS, igual
 * que cualquier ley 1985+.
 * ──────────────────────────────────────────────────────────
 */

import { pool } from "../comun/db";
import { sleep as dormir, fetchWithTimeout } from "../comun/http";

export const SCRAPER_NOMBRE = "leyes-historicas";
/** Piso del dataset de Parlamento: no probamos años >= esto (ya cubiertos). */
export const AÑO_LIMITE = 1985;
/** Año de la Ley N° 1 (verificado: impo.com.uy/bases/leyes/1-1830). */
export const AÑO_INICIO_DEFAULT = 1830;
/** Tamaño del bloque de años que se prueba por iteración para un mismo número. */
export const MAX_AÑOS_ADELANTE = 3;
export const PAUSA_MS = 300;
export const MAX_REINTENTOS = 3;
export const BACKOFF_BASE_MS = 1000;

export function urlLeyHistorica(numero: number, anio: number): string {
  return `https://www.impo.com.uy/bases/leyes/${numero}-${anio}`;
}

/**
 * Durante la dictadura (1973-1985) el Poder Ejecutivo legisló por
 * "Decreto-Ley", con el MISMO número global que las leyes pero servido
 * por IMPO bajo esta otra ruta (mismo formato de ficha y misma
 * heurística de existencia que /bases/leyes/).
 */
export function urlDecretoLeyHistorica(numero: number, anio: number): string {
  return `https://www.impo.com.uy/bases/decretos-ley/${numero}-${anio}`;
}

function fuenteIdHistorica(numero: number): string {
  return `impo-ley-historica-${numero}`;
}

function fuenteIdPipeline(numero: number): string {
  return `parlamento-ley-${numero}`;
}

interface Descarga {
  existe: boolean;
  html: string;
  url: string;
}

/**
 * Baja una URL (ISO-8859-1 → UTF-8) y clasifica si existe según el
 * <title>: "Ley N°…" / "Decreto Ley N°…" = real, "Ingreso - IMPO" (u
 * otro) = inexistente para ese número-año. Misma heurística que decretos.ts.
 */
async function descargarUrl(url: string): Promise<{ existe: boolean; html: string }> {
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
      return { existe: /ley/i.test(titulo), html };
    } catch (err) {
      ultimoError = err;
      if (intento < MAX_REINTENTOS) {
        await dormir(BACKOFF_BASE_MS * Math.pow(2, intento - 1));
      }
    }
  }

  throw new Error(`Falló después de ${MAX_REINTENTOS} intentos: ${ultimoError}`);
}

/**
 * Prueba primero /bases/leyes/<n>-<año> (leyes ordinarias) y, si es un
 * stub, /bases/decretos-ley/<n>-<año> (numeración de la dictadura,
 * 1973-1985 — ver urlDecretoLeyHistorica). Devuelve la URL que resultó
 * "real" (o la de leyes, por defecto, si ninguna existe).
 */
async function descargarLey(numero: number, anio: number): Promise<Descarga> {
  const urlLey = urlLeyHistorica(numero, anio);
  const porLey = await descargarUrl(urlLey);
  if (porLey.existe) return { existe: true, html: porLey.html, url: urlLey };

  await dormir(PAUSA_MS);

  const urlDecretoLey = urlDecretoLeyHistorica(numero, anio);
  const porDecretoLey = await descargarUrl(urlDecretoLey);
  if (porDecretoLey.existe) return { existe: true, html: porDecretoLey.html, url: urlDecretoLey };

  return { existe: false, html: porLey.html, url: urlLey };
}

type Hallazgo = { encontrado: true; año: number; html: string; url: string } | { encontrado: false };

/**
 * Busca el número N a partir de `añoBase`, hasta AÑO_LIMITE INCLUSIVE
 * (el piso del barrido es el número de ley, no el año: el dataset del
 * Parlamento arranca en el número 15736, pero los últimos Decreto-Ley
 * anteriores a ese número están fechados en 1985 — verificado con
 * 15699-15735, "Decreto Ley N°… " /1985):
 *
 *  - Tier 1 (caso normal): bloque de MAX_AÑOS_ADELANTE años consecutivos.
 *    Cubre el desfase típico entre el puntero y el año real.
 *  - Tier 2 (huecos de numeración, p.ej. 8941-9037 nunca publicados en
 *    IMPO, en torno al golpe de 1933): si el bloque falla, prueba años
 *    cada vez más lejanos con saltos que se duplican (exponencial) hasta
 *    AÑO_LIMITE. Si alguno existe, escanea linealmente hacia atrás desde
 *    ahí para precisar el año exacto. Si ninguno existe, da el número por
 *    no-existente con costo O(log(AÑO_LIMITE - añoBase)) en vez de
 *    O(AÑO_LIMITE - añoBase) — crítico para no quemar horas en huecos.
 */
async function buscarLey(numero: number, añoBase: number): Promise<Hallazgo> {
  let cota = añoBase;
  const finBloque = Math.min(añoBase + MAX_AÑOS_ADELANTE, AÑO_LIMITE + 1);
  for (let a = añoBase; a < finBloque; a++) {
    const { existe, html, url } = await descargarLey(numero, a);
    if (existe) return { encontrado: true, año: a, html, url };
    await dormir(PAUSA_MS);
  }
  cota = finBloque;

  let salto = MAX_AÑOS_ADELANTE;
  while (cota <= AÑO_LIMITE) {
    const probe = Math.min(cota + salto - 1, AÑO_LIMITE);
    const { existe, html, url } = await descargarLey(numero, probe);
    await dormir(PAUSA_MS);
    if (existe) {
      // Escaneo lineal hacia atrás para el año exacto (probe ya confirmado).
      for (let a = probe - 1; a >= cota; a--) {
        const r = await descargarLey(numero, a);
        await dormir(PAUSA_MS);
        if (r.existe) return { encontrado: true, año: a, html: r.html, url: r.url };
      }
      return { encontrado: true, año: probe, html, url };
    }
    cota = probe + 1;
    salto *= 2;
  }

  return { encontrado: false };
}

async function guardarHistorica(
  numero: number,
  anio: number,
  estado: "completado" | "no_existe",
  url: string,
  html: string | null,
  errorMsg: string | null
): Promise<void> {
  await pool.query(
    `
    INSERT INTO raw_impo_leyes_historicas (fuente_id, numero, anio, url, estado, html, error_msg)
    VALUES ($1, $2, $3, $4, $5, $6, $7)
    ON CONFLICT (fuente_id) DO UPDATE SET
      anio = EXCLUDED.anio,
      url = EXCLUDED.url,
      estado = EXCLUDED.estado,
      html = EXCLUDED.html,
      error_msg = EXCLUDED.error_msg,
      fecha_scraping = NOW()
    `,
    [fuenteIdHistorica(numero), numero, anio, url, estado, html, errorMsg]
  );
}

/**
 * Inserta la ley encontrada en el pipeline existente (raw_parlamento_leyes_promulgadas
 * + raw_impo_textos_leyes) para que --normalizar/--embeddings/--resumenes la procesen
 * sin ningún cambio, igual que las leyes 1985+. Payload mínimo: lo único que
 * normalizar.ts necesita del payload (Titulo/Fecha) lo obtiene del propio HTML
 * vía parsearHtmlImpo; el payload solo deja constancia del origen.
 */
async function puentearAlPipeline(numero: number, anio: number, url: string, html: string): Promise<void> {
  const fuenteId = fuenteIdPipeline(numero);

  await pool.query(
    `
    INSERT INTO raw_parlamento_leyes_promulgadas (fuente_id, año_consultado, payload)
    VALUES ($1, $2, $3)
    ON CONFLICT (fuente_id) DO NOTHING
    `,
    [fuenteId, anio, JSON.stringify({ Numero_de_Ley: String(numero), _fuente: "impo-historica" })]
  );

  await pool.query(
    `
    INSERT INTO raw_impo_textos_leyes (fuente_id, url, estado, html, error_msg)
    VALUES ($1, $2, 'completado', $3, NULL)
    ON CONFLICT (fuente_id) DO UPDATE SET
      url = EXCLUDED.url,
      estado = 'completado',
      html = EXCLUDED.html,
      error_msg = NULL,
      fecha_scraping = NOW()
    `,
    [fuenteId, url, html]
  );
}

/**
 * Número de ley más bajo del dataset REAL del Parlamento (techo exclusivo
 * del barrido). Excluye las filas puenteadas por este mismo scraper
 * (payload._fuente = 'impo-historica'), que de otro modo bajarían el
 * piso a medida que avanza el barrido.
 */
async function numeroMaximo(): Promise<number> {
  const r = await pool.query<{ min: string | null }>(
    `
    SELECT MIN((payload->>'Numero_de_Ley')::int) AS min
    FROM raw_parlamento_leyes_promulgadas
    WHERE payload->>'Numero_de_Ley' ~ '^[0-9]+$'
      AND (payload->>'Numero_de_Ley')::int > 0
      AND payload->>'_fuente' IS DISTINCT FROM 'impo-historica'
    `
  );
  return r.rows[0]?.min ? parseInt(r.rows[0].min, 10) : 0;
}

/** Punto de reanudación: siguiente número a procesar + año del que retomar el puntero. */
async function progreso(): Promise<{ numeroInicio: number; añoInicio: number }> {
  const r = await pool.query<{ numero: number; anio: number }>(
    `SELECT numero, anio FROM raw_impo_leyes_historicas ORDER BY numero DESC LIMIT 1`
  );
  if (r.rows.length === 0) return { numeroInicio: 1, añoInicio: AÑO_INICIO_DEFAULT };
  return { numeroInicio: r.rows[0].numero + 1, añoInicio: r.rows[0].anio };
}

interface LeyesHistoricasOpts {
  dryRun: boolean;
  limite?: number;
}

export async function leyesHistoricas(opts: LeyesHistoricasOpts): Promise<void> {
  const { dryRun, limite } = opts;

  console.log("━".repeat(64));
  console.log("  Scraper IMPO - Leyes históricas (pre-1985)");
  console.log("━".repeat(64));
  console.log(`  Modo: ${dryRun ? "DRY RUN (no escribe en la base)" : "EXECUTE"}`);

  const numeroMax = await numeroMaximo();
  if (!numeroMax) {
    console.log("  ⚠ No se pudo determinar el piso de numeración (raw_parlamento_leyes_promulgadas");
    console.log("    vacía o sin Numero_de_Ley numérico). Corré primero --backfill. Abortando.");
    return;
  }

  const { numeroInicio, añoInicio } = await progreso();
  console.log(`  Piso del dataset Parlamento: número ${numeroMax}`);
  console.log(`  Barrido: número ${numeroInicio}..${numeroMax - 1}, año inicial ${añoInicio}`);
  console.log(`  Ventana: ${MAX_AÑOS_ADELANTE} años por número · límite ${AÑO_LIMITE}`);
  console.log("━".repeat(64));

  if (numeroInicio >= numeroMax) {
    console.log("  ⊘ Barrido ya completo (no quedan números por procesar).");
    return;
  }

  const tope = limite ? Math.min(numeroMax - 1, numeroInicio + limite - 1) : numeroMax - 1;
  let año = añoInicio;
  let encontradas = 0;
  let noEncontradas = 0;
  const t0 = Date.now();

  for (let n = numeroInicio; n <= tope; n++) {
    const hallazgo = await buscarLey(n, año);

    if (hallazgo.encontrado) {
      if (!dryRun) {
        await guardarHistorica(n, hallazgo.año, "completado", hallazgo.url, hallazgo.html, null);
        await puentearAlPipeline(n, hallazgo.año, hallazgo.url, hallazgo.html);
      }
      console.log(`  ✓ ley ${n}/${hallazgo.año} (${(hallazgo.html.length / 1024).toFixed(1)} KB)`);
      año = hallazgo.año;
      encontradas++;
    } else {
      noEncontradas++;
      if (!dryRun) await guardarHistorica(n, año, "no_existe", urlLeyHistorica(n, año), null, null);
      console.log(`  · ley ${n}: no encontrada hasta ${AÑO_LIMITE} — año queda en ${año}`);
    }

    await dormir(PAUSA_MS);

    if (n % 100 === 0) {
      const min = ((Date.now() - t0) / 60000).toFixed(1);
      console.log(`  … progreso: ${n}/${tope} (${encontradas} encontradas, ${noEncontradas} sin hallar, año=${año}, ${min} min)`);
    }
  }

  const min = ((Date.now() - t0) / 60000).toFixed(1);
  console.log(`\n  Encontradas:   ${encontradas}`);
  console.log(`  No encontradas: ${noEncontradas}`);
  console.log(`  Total en ${min} min`);
  if (dryRun) {
    console.log(`\n  ℹ Esto fue un DRY RUN. No se escribió nada en la base.`);
  } else if (encontradas > 0) {
    console.log(`\n  ℹ Corré --normalizar (y luego --embeddings/--resumenes) para incorporarlas al buscador.`);
  }
}
