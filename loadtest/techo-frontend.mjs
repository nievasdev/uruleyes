/**
 * techo-frontend.mjs — Corre carga-frontend.mjs en K procesos paralelos
 * y agrega los resultados, para que el cuello sea el SERVER y no el
 * generador (un solo Node single-thread se queda corto a caudales altos).
 *
 *   TOTAL=30000 SHARDS=4 DURACION_S=60 BASE_URL=http://localhost:4100 \
 *     node loadtest/techo-frontend.mjs
 */
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const TOTAL = parseInt(process.env.TOTAL ?? "30000", 10);
const SHARDS = parseInt(process.env.SHARDS ?? "4", 10);
const DURACION_S = parseInt(process.env.DURACION_S ?? "60", 10);
const BASE_URL = process.env.BASE_URL ?? "http://localhost:4100";
const TIMEOUT_MS = process.env.TIMEOUT_MS ?? "8000";

const dir = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(dir, "carga-frontend.mjs");
const porShard = Math.round(TOTAL / SHARDS);

function correrShard(i) {
  return new Promise((resolve) => {
    const env = { ...process.env, USUARIOS: String(porShard), DURACION_S: String(DURACION_S), BASE_URL, TIMEOUT_MS };
    const p = spawn(process.execPath, [script], { env });
    let out = "";
    p.stdout.on("data", d => (out += d));
    p.stderr.on("data", () => {});
    p.on("close", () => {
      try {
        const j = out.slice(out.indexOf("{"), out.lastIndexOf("}") + 1);
        resolve(JSON.parse(j));
      } catch {
        resolve(null);
      }
    });
  });
}

const e503 = x => (x?.status?.["503"]) ?? 0;
const eto = x => (x?.errores?.timeout) ?? 0;

(async () => {
  console.log(`▶ Techo frontend: ${TOTAL} usuarios/min en ${SHARDS} procesos (${porShard} c/u) x ${DURACION_S}s → ${BASE_URL}`);
  const t0 = Date.now();
  const res = (await Promise.all(Array.from({ length: SHARDS }, (_, i) => correrShard(i)))).filter(Boolean);
  const wall = (Date.now() - t0) / 1000;

  if (res.length === 0) { console.log("  ✗ ningún shard devolvió resultado"); return; }

  const sum = (f) => res.reduce((a, r) => a + f(r), 0);
  const maxp99 = (k) => Math.max(...res.map(r => r[k].p99));
  const usuariosOk = sum(r => r.usuarios.ok), usuariosErr = sum(r => r.usuarios.err);
  const reqTotal = sum(r => r.throughput.reqTotal);
  const durMax = Math.max(...res.map(r => r.duracionRealS));

  console.log(`\n══ AGREGADO (${SHARDS} shards) ══`);
  console.log(`  usuarios OK=${usuariosOk} ERR=${usuariosErr}  (${(100 * usuariosErr / (usuariosOk + usuariosErr)).toFixed(1)}% err)`);
  console.log(`  req totales=${reqTotal}  req/s≈${(reqTotal / wall).toFixed(0)}  durReal(max shard)=${durMax}s  wall=${wall.toFixed(0)}s`);
  console.log(`  buscarLeyes:    p99(max)=${maxp99("buscarLeyes")}ms  503=${sum(r => e503(r.buscarLeyes))}  timeout=${sum(r => eto(r.buscarLeyes))}`);
  console.log(`  buscarArticulos:p99(max)=${maxp99("buscarArticulos")}ms  503=${sum(r => e503(r.buscarArticulos))}  timeout=${sum(r => eto(r.buscarArticulos))}`);
  console.log(`  ley(detalle):   p99(max)=${maxp99("ley")}ms  503=${sum(r => e503(r.ley))}  timeout=${sum(r => eto(r.ley))}`);
})();
