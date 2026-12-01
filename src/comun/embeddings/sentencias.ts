/**
 * embeddings-sentencias.ts
 * ──────────────────────────────────────────────────────────
 * Búsqueda semántica sobre jurisprudencia (ver embeddings.ts para
 * el equivalente en leyes). A diferencia de los artículos de ley,
 * las sentencias son documentos LARGOS (2k-30k chars) que no
 * entran en la ventana del modelo (e5-small, MAX_CHARS=1200), así
 * que se parten en chunks (chunking.ts) y se embebe cada uno por
 * separado en `sentencias_chunks.embedding`. Además se calcula un
 * embedding a nivel SENTENCIA (`sentencias.embedding`) vectorizando
 * el resumen curado (o, si no hay, el arranque del texto), igual
 * criterio que `leyes.embedding` para los resúmenes de ley.
 *
 * Pendientes: sentencias con texto no vacío que no tienen chunks
 * todavía, o cuya fecha_normalizacion es posterior al chunking
 * anterior (re-normalizada → re-chunkear). Por cada una, dentro de
 * una transacción: borra sus chunks viejos, los recalcula con
 * partirEnChunks, embebe cada uno ("passage: ", convención e5) y
 * los inserta, más el embedding de sentencia. Paginado con cursor
 * por id (igual patrón que normalizar-sentencias.ts) para avanzar
 * de verdad incluso en --dry-run, donde nada se escribe y por lo
 * tanto un filtro "todavía pendiente" nunca se achicaría solo.
 *
 * Modo --embeddings-sentencias: incremental, resumible (corta y
 * sigue donde quedó — la próxima corrida retoma por la misma query
 * de pendientes).
 * ──────────────────────────────────────────────────────────
 */

import { pool } from "../db";
import { embed as embeber, toVectorLiteral as vectorALiteral } from "./embedding-model";
import { splitIntoChunks as partirEnChunks } from "../text-chunks";

const LOTE = 20;
/** Si no hay resumen curado, se embebe el arranque del texto (chars). */
const CHARS_FALLBACK_RESUMEN = 500;

interface Pendiente {
  id: number;
  numero: string;
  anio: number | null;
  sede: string;
  resumen: string | null;
  texto: string;
}

/** true si la columna embedding existe (la migración pgvector corrió OK). */
async function columnaEmbeddingExiste(tabla: string): Promise<boolean> {
  const r = await pool.query(
    `SELECT 1 FROM information_schema.columns
     WHERE table_name = $1 AND column_name = 'embedding'`,
    [tabla]
  );
  return r.rows.length > 0;
}

/**
 * Lote de sentencias pendientes de (re)chunkear + embeber. Cursor por
 * id (igual patrón que normalizar-sentencias.ts): garantiza avance real
 * corrida a corrida, incluso en --dry-run donde nada se escribe (si se
 * re-consultara el WHERE incremental desde cero, el mismo lote volvería
 * a salir siempre y el loop no terminaría nunca).
 */
async function obtenerPendientes(lote: number, desdeId: number): Promise<Pendiente[]> {
  const r = await pool.query<Pendiente>(
    `
    SELECT s.id, s.numero, s.anio, s.sede, s.resumen, s.texto
    FROM sentencias s
    LEFT JOIN (
      SELECT sentencia_id, MIN(fecha_calculo) AS min_fecha
      FROM sentencias_chunks
      GROUP BY sentencia_id
    ) c ON c.sentencia_id = s.id
    WHERE s.texto IS NOT NULL AND btrim(s.texto) <> '' AND s.id > $2
      AND (c.sentencia_id IS NULL OR s.fecha_normalizacion > c.min_fecha)
    ORDER BY s.id
    LIMIT $1
    `,
    [lote, desdeId]
  );
  return r.rows;
}

/** Texto a embeber para el vector de sentencia (nivel documento). */
function textoResumenSentencia(fila: Pendiente): string {
  const cuerpo = fila.resumen ?? fila.texto.slice(0, CHARS_FALLBACK_RESUMEN);
  return fila.anio !== null
    ? `Sentencia ${fila.numero}/${fila.anio} ${fila.sede}: ${cuerpo}`
    : `Sentencia ${fila.numero} ${fila.sede}: ${cuerpo}`;
}

async function procesarSentencia(fila: Pendiente, dryRun: boolean): Promise<number> {
  const chunks = partirEnChunks(fila.texto);
  const textoSentencia = textoResumenSentencia(fila);

  // Un solo llamado a embeber() por sentencia (chunks + resumen juntos):
  // el modelo ya está cargado como singleton (embeddings-core.ts) y desde
  // acá se sigue evitando el overhead de N invocaciones chicas. Puertas
  // adentro, embeber() parte esta lista en sub-lotes acotados (MAX_BATCH)
  // antes de llamar al extractor ONNX, así que una sentencia larga (se
  // vieron hasta 262 chunks) no infla la memoria del modelo — ver el
  // comentario de cabecera de embeddings-core.ts para el porqué del tope.
  const vectores = await embeber([...chunks, textoSentencia], "passage");
  const vectoresChunks = vectores.slice(0, chunks.length);
  const vectorSentencia = vectores[vectores.length - 1];

  if (dryRun) return chunks.length;

  const cliente = await pool.connect();
  try {
    await cliente.query("BEGIN");
    await cliente.query(`DELETE FROM sentencias_chunks WHERE sentencia_id = $1`, [fila.id]);
    for (let i = 0; i < chunks.length; i++) {
      await cliente.query(
        `
        INSERT INTO sentencias_chunks (sentencia_id, ordinal, texto, embedding, fecha_calculo)
        VALUES ($1, $2, $3, $4::vector, NOW())
        `,
        [fila.id, i, chunks[i], vectorALiteral(vectoresChunks[i])]
      );
    }
    await cliente.query(
      `UPDATE sentencias SET embedding = $2::vector WHERE id = $1`,
      [fila.id, vectorALiteral(vectorSentencia)]
    );
    await cliente.query("COMMIT");
  } catch (err) {
    await cliente.query("ROLLBACK");
    throw err;
  } finally {
    cliente.release();
  }
  return chunks.length;
}

export interface EmbeddingsSentenciasOpts {
  dryRun: boolean;
  limite?: number;
}

export async function generarEmbeddingsSentencias(opts: EmbeddingsSentenciasOpts): Promise<number> {
  const { dryRun, limite } = opts;

  console.log("━".repeat(64));
  console.log("  Embeddings semánticos - sentencias (chunking)");
  console.log("━".repeat(64));
  console.log(`  Modo: ${dryRun ? "DRY RUN (no escribe en la base)" : "EXECUTE"}`);

  if (!(await columnaEmbeddingExiste("sentencias_chunks"))) {
    console.log("\n  ⚠ pgvector no está instalado en el servidor — nada que hacer.");
    return 0;
  }

  const t0 = Date.now();
  let procesadas = 0;
  let chunksGenerados = 0;
  let errores = 0;
  let desdeId = 0;

  for (;;) {
    const restante = limite !== undefined ? limite - procesadas : undefined;
    if (restante !== undefined && restante <= 0) break;
    const lote = await obtenerPendientes(Math.min(LOTE, restante ?? LOTE), desdeId);
    if (lote.length === 0) break;
    desdeId = lote[lote.length - 1].id;

    for (const fila of lote) {
      try {
        chunksGenerados += await procesarSentencia(fila, dryRun);
        procesadas++;
        if (procesadas % 100 === 0) {
          const seg = (Date.now() - t0) / 1000;
          const ritmo = procesadas / Math.max(seg, 1);
          console.log(`  … ${procesadas} sentencias embebidas (${chunksGenerados} chunks, ${ritmo.toFixed(1)}/s)`);
        }
      } catch (err) {
        errores++;
        const msg = err instanceof Error ? err.message : String(err);
        console.log(`    ✗ sentencia ${fila.id} (${fila.numero} ${fila.sede}): ${msg}`);
      }
    }
  }

  const min = ((Date.now() - t0) / 60000).toFixed(1);
  console.log(`\n  Completadas: ${procesadas} sentencias · ${chunksGenerados} chunks · errores: ${errores} · ${min} min`);
  if (dryRun) {
    console.log(`\n  ℹ Esto fue un DRY RUN. No se escribió nada en la base.`);
  }
  return procesadas;
}
