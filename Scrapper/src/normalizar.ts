/**
 * normalizar.ts
 * ──────────────────────────────────────────────────────────
 * Etapa de normalización: a partir de las tablas raw
 * (raw_parlamento_leyes_promulgadas + raw_impo_textos_leyes)
 * genera las tablas tratadas para el buscador:
 *
 *   - leyes           una fila por ley, con metadata + texto plano
 *   - leyes_articulos una fila por artículo (unidad de búsqueda)
 *
 * El campo `acceso` clasifica cada ley:
 *   'completo'   se parseó el HTML de IMPO y se extrajo el texto
 *   'sin_acceso' IMPO devolvió "Acceso no válido" (ley aún no
 *                liberada al público) — se reintenta marcando la
 *                fila raw como error para que --textos la rebaje
 *   'sin_texto'  no hay HTML en raw (pre-1985 o aún no scrapeado)
 *
 * Idempotente: upsert por fuente_id; los artículos se borran y
 * reinsertan dentro de una transacción por ley. Por defecto solo
 * procesa leyes nuevas o cuyo HTML es más nuevo que la última
 * normalización; --full fuerza reprocesar todo.
 * ──────────────────────────────────────────────────────────
 */

import { pool } from "./db";
import { parsearHtmlImpo, fechaPayload, type LeyParseada } from "./normalizar-core";

interface FilaPendiente {
  fuente_id: string;
  payload: { Titulo?: string; Fecha?: string; Numero_de_Ley?: string; _fuente?: string; anio_decreto?: number };
  html: string | null;
}

interface NormalizarOpts {
  dryRun: boolean;
  limite?: number;
  full?: boolean;
}

/**
 * Puentea los decretos ya scrapeados (raw_impo_decretos, estado='completado')
 * a raw_parlamento_leyes_promulgadas + raw_impo_textos_leyes, con el mismo
 * fuente_id (impo-decreto-<numero>-<año>), para que el resto de esta función
 * los procese sin cambios (parsearHtmlImpo funciona igual sobre la ficha de
 * un decreto). El payload marca _fuente: 'impo-decreto' y anio_decreto para
 * que normalizar() los clasifique como tipo_norma='decreto'.
 */
async function puentearDecretosPendientes(dryRun: boolean): Promise<number> {
  const pendientes = await pool.query<{ fuente_id: string; numero: number; anio: number; url: string; html: string }>(
    `
    SELECT d.fuente_id, d.numero, d.anio, d.url, d.html
    FROM raw_impo_decretos d
    LEFT JOIN raw_parlamento_leyes_promulgadas p ON p.fuente_id = d.fuente_id
    WHERE d.estado = 'completado' AND d.html IS NOT NULL AND p.fuente_id IS NULL
    `
  );

  if (dryRun || pendientes.rows.length === 0) return pendientes.rows.length;

  for (const d of pendientes.rows) {
    await pool.query(
      `
      INSERT INTO raw_parlamento_leyes_promulgadas (fuente_id, año_consultado, payload)
      VALUES ($1, $2, $3)
      ON CONFLICT (fuente_id) DO NOTHING
      `,
      [d.fuente_id, d.anio, JSON.stringify({ Numero_de_Ley: String(d.numero), _fuente: "impo-decreto", anio_decreto: d.anio })]
    );
    await pool.query(
      `
      INSERT INTO raw_impo_textos_leyes (fuente_id, url, estado, html, error_msg)
      VALUES ($1, $2, 'completado', $3, NULL)
      ON CONFLICT (fuente_id) DO NOTHING
      `,
      [d.fuente_id, d.url, d.html]
    );
  }

  return pendientes.rows.length;
}

export async function normalizar(opts: NormalizarOpts): Promise<void> {
  const { dryRun, limite, full } = opts;

  const puenteados = await puentearDecretosPendientes(dryRun);
  if (puenteados > 0) {
    console.log(`  Decretos puenteados al pipeline: ${puenteados}${dryRun ? " (dry-run, no se escribió)" : ""}`);
  }

  console.log("━".repeat(64));
  console.log("  Normalización - tabla leyes + leyes_articulos");
  console.log("━".repeat(64));
  console.log(`  Modo: ${dryRun ? "DRY RUN (no escribe en la base)" : "EXECUTE"}${full ? " (FULL: reprocesa todo)" : ""}`);

  // Pendientes: leyes nuevas o cuyo raw cambió después de la última normalización.
  const res = await pool.query<FilaPendiente>(
    `
    SELECT p.fuente_id, p.payload, t.html
    FROM raw_parlamento_leyes_promulgadas p
    LEFT JOIN raw_impo_textos_leyes t
      ON t.fuente_id = p.fuente_id AND t.estado = 'completado'
    LEFT JOIN leyes l ON l.fuente_id = p.fuente_id
    WHERE ${full ? "TRUE" : `
      l.fuente_id IS NULL
      OR l.fecha_normalizacion < GREATEST(p.fecha_scraping, COALESCE(t.fecha_scraping, p.fecha_scraping))
      OR (l.acceso <> 'completo' AND t.html IS NOT NULL)
    `}
    ORDER BY p.fuente_id
    ${limite ? `LIMIT ${Math.floor(limite)}` : ""}
    `
  );

  console.log(`  Pendientes: ${res.rows.length}`);
  console.log("━".repeat(64));

  let completas = 0, sinAcceso = 0, sinTexto = 0, errores = 0;

  for (const fila of res.rows) {
    const numeroLey = parseInt(String(fila.payload.Numero_de_Ley), 10);
    const esDecreto = fila.payload._fuente === "impo-decreto";
    const tipoNorma = esDecreto ? "decreto" : "ley";
    const anioNorma = esDecreto ? fila.payload.anio_decreto ?? null : null;

    let parsed: LeyParseada | null = null;
    let acceso: "completo" | "sin_acceso" | "sin_texto" = "sin_texto";

    if (fila.html) {
      try {
        parsed = parsearHtmlImpo(fila.html);
        acceso = parsed.sinAcceso ? "sin_acceso" : "completo";
      } catch (err) {
        errores++;
        console.log(`  ✗ ${fila.fuente_id}: error parseando: ${err instanceof Error ? err.message : err}`);
        continue;
      }
    }

    const titulo = parsed?.titulo ?? fila.payload.Titulo ?? null;
    const fechaProm = parsed?.fechaPromulgacion ?? fechaPayload(fila.payload.Fecha);

    if (acceso === "completo") completas++;
    else if (acceso === "sin_acceso") sinAcceso++;
    else sinTexto++;

    if (dryRun) {
      console.log(`  · ${fila.fuente_id} [${acceso}] ${parsed?.articulos.length ?? 0} artículos — ${titulo?.slice(0, 60)}`);
      continue;
    }

    const cliente = await pool.connect();
    try {
      await cliente.query("BEGIN");
      await cliente.query(
        `
        INSERT INTO leyes (fuente_id, numero_ley, titulo, fecha_promulgacion,
                           fecha_publicacion, firmantes, texto_completo, acceso,
                           tipo_norma, anio_norma, vigencia, derogada_por)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
        ON CONFLICT (fuente_id) DO UPDATE SET
          numero_ley = EXCLUDED.numero_ley,
          titulo = EXCLUDED.titulo,
          fecha_promulgacion = EXCLUDED.fecha_promulgacion,
          fecha_publicacion = EXCLUDED.fecha_publicacion,
          firmantes = EXCLUDED.firmantes,
          texto_completo = EXCLUDED.texto_completo,
          acceso = EXCLUDED.acceso,
          tipo_norma = EXCLUDED.tipo_norma,
          anio_norma = EXCLUDED.anio_norma,
          vigencia = EXCLUDED.vigencia,
          derogada_por = EXCLUDED.derogada_por,
          fecha_normalizacion = NOW()
        `,
        [
          fila.fuente_id,
          Number.isFinite(numeroLey) ? numeroLey : null,
          titulo,
          fechaProm,
          parsed?.fechaPublicacion ?? null,
          parsed?.firmantes ?? null,
          parsed?.textoCompleto ?? null,
          acceso,
          tipoNorma,
          anioNorma,
          parsed?.vigencia ?? "vigente",
          parsed?.derogadaPor ?? null,
        ]
      );

      await cliente.query("DELETE FROM leyes_articulos WHERE fuente_id = $1", [fila.fuente_id]);
      for (const art of parsed?.articulos ?? []) {
        await cliente.query(
          `INSERT INTO leyes_articulos (fuente_id, ordinal, numero, texto, notas)
           VALUES ($1, $2, $3, $4, $5)`,
          [fila.fuente_id, art.ordinal, art.numero, art.texto, art.notas]
        );
      }
      await cliente.query("COMMIT");
    } catch (err) {
      await cliente.query("ROLLBACK");
      errores++;
      console.log(`  ✗ ${fila.fuente_id}: ${err instanceof Error ? err.message : err}`);
    } finally {
      cliente.release();
    }
  }

  console.log(`\n  Completas:   ${completas}`);
  console.log(`  Sin acceso:  ${sinAcceso} (IMPO aún no las libera; se reintentan)`);
  console.log(`  Sin texto:   ${sinTexto}`);
  console.log(`  Errores:     ${errores}`);

  // Las "sin acceso" tienen un HTML raw inútil: lo marcamos error para
  // que --textos las vuelva a bajar en la próxima corrida.
  if (!dryRun && sinAcceso > 0) {
    await pool.query(
      `
      UPDATE raw_impo_textos_leyes t SET estado = 'error',
        error_msg = 'Acceso no válido (detectado en normalización)'
      FROM leyes l
      WHERE l.fuente_id = t.fuente_id AND l.acceso = 'sin_acceso' AND t.estado = 'completado'
      `
    );
  }

  // Refresca el vocabulario del corpus (palabras sin tildes) usado por
  // la corrección de typos con pg_trgm en el buscador. Incremental: solo
  // analiza las leyes tocadas en esta corrida (ON CONFLICT evita duplicados).
  if (!dryRun && res.rows.length > 0) {
    const t0v = Date.now();
    const vocabRes = await pool.query(
      `
      INSERT INTO busqueda_vocabulario (palabra)
      SELECT DISTINCT w FROM (
        SELECT regexp_split_to_table(
                 lower(unaccent(coalesce(titulo, '') || ' ' || coalesce(texto_completo, ''))),
                 '[^a-z0-9]+'
               ) AS w
        FROM leyes
        WHERE fuente_id = ANY($1)
      ) s
      WHERE length(w) BETWEEN 4 AND 30 AND w !~ '^[0-9]+$'
      ON CONFLICT DO NOTHING
      `,
      [res.rows.map(f => f.fuente_id)]
    );
    console.log(`  Vocabulario: +${vocabRes.rowCount} palabras nuevas (${((Date.now() - t0v) / 1000).toFixed(1)}s)`);
  }

  if (dryRun) {
    console.log(`\n  ℹ Esto fue un DRY RUN. No se escribió nada en la base.`);
  }
}
