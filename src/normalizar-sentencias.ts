/**
 * normalizar-sentencias.ts
 * ──────────────────────────────────────────────────────────
 * Normaliza raw_bjn_sentencias (HTML crudo de fichas BJN) a
 * las tablas buscables `sentencias` + `sentencias_citas`.
 *
 * A diferencia de las leyes, acá NO hay etapa de resúmenes con
 * LLM: la ficha ya trae resumen y descriptores de tesauro
 * curados por el Depto. de Jurisprudencia — se preservan tal
 * cual. La única elaboración propia es la extracción de citas
 * normativas del texto (sentencias-core.ts), que alimenta el
 * cruce jurisprudencia ↔ legislación.
 *
 * Incremental por defecto: procesa las raw con fecha_scraping
 * posterior a la fecha_normalizacion de su sentencia (o nunca
 * normalizadas). --full reprocesa todo (tras un cambio de
 * parser). Idempotente: upsert por fuente_id; las citas se
 * regeneran con delete+insert por sentencia.
 * ──────────────────────────────────────────────────────────
 */

import { pool } from "./db";
import { parsearFicha, fechaAIso, normalizarNumero } from "./bjn-parser";
import { extraerCitas } from "./sentencias-core";

interface FilaRaw {
  id: number;
  fuente_id: string;
  html: string;
}

const LOTE = 200;

/**
 * Lote de raws a normalizar. Paginación por keyset (id > desdeId) en vez
 * de re-consultar el WHERE incremental: evita el loop infinito si una fila
 * falla siempre, y hace que --full avance de verdad (el filtro incremental
 * excluiría lo recién procesado, pero con --full hay que pasar por todo).
 */
async function pendientes(full: boolean, lote: number, desdeId: number): Promise<FilaRaw[]> {
  const filtro = full
    ? ""
    : `AND (s.fuente_id IS NULL OR r.fecha_scraping > s.fecha_normalizacion)`;
  const r = await pool.query<FilaRaw>(
    `
    SELECT r.id, r.fuente_id, r.html
    FROM raw_bjn_sentencias r
    LEFT JOIN sentencias s ON s.fuente_id = r.fuente_id
    WHERE r.estado = 'completado' AND r.html IS NOT NULL AND r.id > $2 ${filtro}
    ORDER BY r.id
    LIMIT $1
    `,
    [lote, desdeId]
  );
  return r.rows;
}

async function guardarSentencia(fuenteId: string, html: string): Promise<"ok" | "sin_ficha"> {
  const ficha = parsearFicha(html);
  if (!ficha || !ficha.numero) return "sin_ficha";

  const { numero, anio, prefijo } = normalizarNumero(ficha.numero);
  // El año ya va en su propia columna: `numero` guarda solo el número (con el
  // prefijo "i"/"SEF" si lo trae). Si el formato no parsea (anio === null) se
  // guarda el crudo para no perder el dato.
  const numeroLimpio = anio === null ? ficha.numero : `${prefijo}${numero}`;
  const citas = extraerCitas(ficha.texto);

  const cliente = await pool.connect();
  try {
    await cliente.query("BEGIN");
    const res = await cliente.query<{ id: number }>(
      `
      INSERT INTO sentencias
        (fuente_id, numero, anio, sede, tipo, importancia, fecha_sentencia, iue,
         procedimiento, materias, firmantes, redactores, descriptores,
         descriptores_texto, resumen, texto, fecha_normalizacion)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,NOW())
      ON CONFLICT (fuente_id) DO UPDATE SET
        numero = EXCLUDED.numero, anio = EXCLUDED.anio, sede = EXCLUDED.sede,
        tipo = EXCLUDED.tipo, importancia = EXCLUDED.importancia,
        fecha_sentencia = EXCLUDED.fecha_sentencia, iue = EXCLUDED.iue,
        procedimiento = EXCLUDED.procedimiento, materias = EXCLUDED.materias,
        firmantes = EXCLUDED.firmantes, redactores = EXCLUDED.redactores,
        descriptores = EXCLUDED.descriptores,
        descriptores_texto = EXCLUDED.descriptores_texto,
        resumen = EXCLUDED.resumen, texto = EXCLUDED.texto,
        fecha_normalizacion = NOW()
      RETURNING id
      `,
      [
        fuenteId,
        numeroLimpio,
        anio,
        ficha.sede,
        ficha.tipo || null,
        ficha.importancia || null,
        fechaAIso(ficha.fecha),
        ficha.iue || null,
        ficha.procedimiento || null,
        ficha.materias,
        ficha.firmantes,
        ficha.redactores,
        ficha.descriptores,
        ficha.descriptores.join(" ") || null,
        ficha.resumen || null,
        ficha.texto || null,
      ]
    );

    const sentenciaId = res.rows[0].id;
    await cliente.query(`DELETE FROM sentencias_citas WHERE sentencia_id = $1`, [sentenciaId]);
    for (const c of citas) {
      await cliente.query(
        `
        INSERT INTO sentencias_citas
          (sentencia_id, tipo_norma, numero_norma, anio_norma, codigo, articulo, cita_texto)
        VALUES ($1,$2,$3,$4,$5,$6,$7)
        `,
        [sentenciaId, c.tipoNorma, c.numeroNorma, c.anioNorma ?? null, c.codigo ?? null, c.articulo, c.citaTexto]
      );
    }
    await cliente.query("COMMIT");
    return "ok";
  } catch (err) {
    await cliente.query("ROLLBACK");
    throw err;
  } finally {
    cliente.release();
  }
}

export interface NormalizarSentenciasOpts {
  dryRun: boolean;
  full?: boolean;
  limite?: number;
}

export async function normalizarSentencias(opts: NormalizarSentenciasOpts): Promise<number> {
  const { dryRun, full = false, limite } = opts;

  console.log("━".repeat(64));
  console.log("  Normalización de jurisprudencia BJN → sentencias + citas");
  console.log("━".repeat(64));
  console.log(`  Modo: ${dryRun ? "DRY RUN" : "EXECUTE"}${full ? " · FULL (reprocesa todo)" : " · incremental"}`);

  const t0 = Date.now();
  let procesadas = 0;
  let sinFicha = 0;
  let errores = 0;

  // Se pagina en lotes para no cargar 100k HTMLs en memoria de una.
  let desdeId = 0;
  for (;;) {
    const restante = limite !== undefined ? limite - procesadas - sinFicha : undefined;
    if (restante !== undefined && restante <= 0) break;
    const lote = await pendientes(full, Math.min(LOTE, restante ?? LOTE), desdeId);
    if (lote.length === 0) break;
    desdeId = lote[lote.length - 1].id;

    for (const fila of lote) {
      try {
        if (dryRun) {
          const ficha = parsearFicha(fila.html);
          if (!ficha || !ficha.numero) sinFicha++;
          else procesadas++;
          continue;
        }
        const r = await guardarSentencia(fila.fuente_id, fila.html);
        if (r === "ok") procesadas++;
        else {
          sinFicha++;
          console.log(`    ⚠ ${fila.fuente_id}: la ficha no parsea, se salta.`);
        }
      } catch (err) {
        errores++;
        const msg = err instanceof Error ? err.message : String(err);
        console.log(`    ✗ ${fila.fuente_id}: ${msg}`);
      }
    }
    if (procesadas % 2000 < LOTE) {
      console.log(`  … ${procesadas} normalizadas`);
    }
  }

  const min = ((Date.now() - t0) / 60000).toFixed(1);
  console.log(`\n  Normalizadas: ${procesadas} · sin ficha: ${sinFicha} · errores: ${errores} · ${min} min`);
  if (dryRun) console.log(`  ℹ DRY RUN: no se escribió nada.`);
  return procesadas;
}
