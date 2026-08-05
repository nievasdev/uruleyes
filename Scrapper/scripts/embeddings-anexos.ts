/**
 * embeddings-anexos.ts — backfill ACOTADO de embeddings.
 *
 * Uso puntual: tras rellenar los anexos (decretos-reglamento + códigos), sus
 * artículos quedan con embedding NULL. El runner normal (`--embeddings`) toma
 * TODOS los `embedding IS NULL` del corpus, que en una base parcialmente
 * embebida son cientos de miles. Este script embebe SOLO los artículos de las
 * normas indicadas, para poder migrar a producción justo lo que falta.
 *
 * Reusa `embeber`/`vectorALiteral` de embeddings-core (mismo modelo, mismas
 * dims, mismo MAX_CHARS) — no duplica la lógica de inferencia.
 *
 *   npx tsx scripts/embeddings-anexos.ts <archivo-con-fuente_ids>
 */
import { readFileSync } from "fs";
import { pool } from "../src/db";
import { MODELO, DIMS, embeber, vectorALiteral } from "../src/embeddings-core";

const LOTE = 32;

async function main(): Promise<void> {
  const archivo = process.argv[2];
  if (!archivo) {
    console.error("Falta el archivo con los fuente_id (uno por línea).");
    process.exit(1);
  }
  const ids = readFileSync(archivo, "utf8").split("\n").map(s => s.trim()).filter(Boolean);
  console.log(`  Modelo: ${MODELO} (${DIMS} dims, local/CPU)`);
  console.log(`  Normas objetivo: ${ids.length}`);

  // Mismo texto_embeber que el runner de embeddings.ts (título + artículo).
  const res = await pool.query<{ id: number; texto_embeber: string }>(
    `SELECT a.id,
            coalesce('Ley ' || l.numero_ley || ': ', '') || coalesce(l.titulo, '') ||
            E'\nArtículo ' || a.numero || ': ' || a.texto AS texto_embeber
     FROM leyes_articulos a
     JOIN leyes l ON l.fuente_id = a.fuente_id
     WHERE a.embedding IS NULL AND a.fuente_id = ANY($1)
     ORDER BY a.id`,
    [ids]
  );
  const pendientes = res.rows;
  console.log(`  Artículos a embeber: ${pendientes.length}`);
  if (pendientes.length === 0) {
    await pool.end();
    return;
  }

  const t0 = Date.now();
  let hechos = 0;
  for (let i = 0; i < pendientes.length; i += LOTE) {
    const lote = pendientes.slice(i, i + LOTE);
    const vectores = await embeber(lote.map(p => p.texto_embeber), "passage");
    await pool.query(
      `UPDATE leyes_articulos a SET embedding = b.emb::vector
       FROM (SELECT unnest($1::int[]) AS id, unnest($2::text[]) AS emb) b
       WHERE a.id = b.id`,
      [lote.map(p => p.id), vectores.map(vectorALiteral)]
    );
    hechos += lote.length;
    if (hechos % (LOTE * 10) === 0 || hechos === pendientes.length) {
      const seg = (Date.now() - t0) / 1000;
      console.log(`  ${hechos}/${pendientes.length}  (${(hechos / seg).toFixed(1)}/s, ${seg.toFixed(0)}s)`);
    }
  }
  console.log(`  ✓ Listo en ${((Date.now() - t0) / 1000).toFixed(0)}s`);
  await pool.end();
}

main().catch(e => { console.error(e); process.exit(1); });
