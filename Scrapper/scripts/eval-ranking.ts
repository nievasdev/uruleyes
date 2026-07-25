/**
 * eval-ranking.ts
 * ──────────────────────────────────────────────────────────
 * Runner de terminal del set golden (src/eval/golden.ts): pega
 * contra el canal interno /api/admin/buscar/leyes (NO loguea en
 * busquedas_log) para cada query, corre evaluarGolden y muestra
 * una tabla + resumen de en qué puesto salió la ley esperada.
 *
 * Uso:
 *   ADMIN_KEY=... npx tsx scripts/eval-ranking.ts
 *
 * Variables de entorno:
 *   EVAL_API_URL  base de la API (default http://127.0.0.1:4000)
 *   ADMIN_KEY     clave del canal interno /api/admin/* (obligatoria)
 *   EVAL_TOP_K    top-K a considerar (default 5)
 * ──────────────────────────────────────────────────────────
 */
import { GOLDEN } from "../src/eval/golden.js";
import { evaluarGolden, type BuscarFn } from "../src/eval/evaluar.js";

const BASE_URL = process.env.EVAL_API_URL ?? "http://127.0.0.1:4000";
const ADMIN_KEY = process.env.ADMIN_KEY ?? "";
const TOP_K = Number(process.env.EVAL_TOP_K ?? "5");

if (!ADMIN_KEY) {
  console.error("Falta ADMIN_KEY en el entorno");
  process.exit(1);
}

const buscar: BuscarFn = async (q) => {
  const res = await fetch(
    `${BASE_URL}/api/admin/buscar/leyes?q=${encodeURIComponent(q)}&pageSize=20`,
    { headers: { "X-Admin-Key": ADMIN_KEY } },
  );
  if (!res.ok) {
    throw new Error(`GET /api/admin/buscar/leyes falló con status ${res.status} (q="${q}")`);
  }
  const json = (await res.json()) as { data?: Array<{ fuente_id: string }> };
  return (json.data ?? []).map((f) => f.fuente_id);
};

async function main() {
  const resumen = await evaluarGolden(GOLDEN, buscar, TOP_K);

  console.log(`Evaluando ranking contra ${BASE_URL} (top-${TOP_K})\n`);

  console.table(
    resumen.resultados.map((r) => ({
      q: r.q,
      esperado: r.esperado,
      puesto: r.puesto ?? "—",
      topK: r.enTopK ? "✓" : "✗",
    })),
  );

  const porcentaje = (resumen.precisionTopK * 100).toFixed(0);
  console.log(`\nLínea base: ${resumen.enTopK}/${resumen.total} en top-K (${porcentaje}%)`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
