// Combina coverage/unit y coverage/int, imprime la tabla por carpeta y
// falla si alguna carpeta queda debajo de su piso (PISOS, en % de líneas y
// ramas). Los pisos de lo que no es API son lo medido el 2026-09-21
// redondeado hacia abajo: evitan que baje, no obligan a subir.
import { createRequire } from "node:module";
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
const require = createRequire(import.meta.url);
const lib = require("istanbul-lib-coverage");

const PISOS = {
  "src/api/buscar": { lineas: 100, ramas: 100 },
  "src/api": { lineas: 100, ramas: 100 },
  "src/comun/embeddings": { lineas: 64, ramas: 0 },
  "src/comun": { lineas: 74, ramas: 0 },
  "src/eval": { lineas: 60, ramas: 0 },
  "src/ingesta/sentencias": { lineas: 35, ramas: 0 },
  "src/ingesta": { lineas: 39, ramas: 0 },
};

const mapa = lib.createCoverageMap({});
for (const d of ["unit", "int"]) {
  mapa.merge(JSON.parse(readFileSync(`coverage/${d}/coverage-final.json`, "utf8")));
}
mkdirSync("coverage/combinado", { recursive: true });
writeFileSync("coverage/combinado/coverage-final.json", JSON.stringify(mapa.toJSON()));

const raiz = process.cwd() + "/";
// Carpeta más específica de PISOS que contiene al archivo.
const carpetaDe = rel =>
  Object.keys(PISOS).sort((a, b) => b.length - a.length).find(c => rel.startsWith(c + "/"));

const acumulado = {};
for (const f of mapa.files()) {
  const c = carpetaDe(f.replace(raiz, ""));
  if (!c) continue;
  const s = mapa.fileCoverageFor(f).toSummary().data;
  acumulado[c] ??= { lc: 0, lt: 0, rc: 0, rt: 0 };
  acumulado[c].lc += s.lines.covered; acumulado[c].lt += s.lines.total;
  acumulado[c].rc += s.branches.covered; acumulado[c].rt += s.branches.total;
}

const pct = (c, t) => (t === 0 ? 100 : (100 * c) / t);
let falla = false;
for (const [c, a] of Object.entries(acumulado).sort()) {
  const l = pct(a.lc, a.lt), r = pct(a.rc, a.rt);
  const ok = l >= PISOS[c].lineas && r >= PISOS[c].ramas;
  if (!ok) falla = true;
  console.log(`${ok ? "✓" : "✗"} ${c.padEnd(26)} líneas ${l.toFixed(1).padStart(5)}% (piso ${PISOS[c].lineas})` +
    `  ramas ${r.toFixed(1).padStart(5)}% (piso ${PISOS[c].ramas})`);
}
const t = mapa.getCoverageSummary().data;
console.log(`\nTOTAL: líneas ${t.lines.pct}% · ramas ${t.branches.pct}% · funciones ${t.functions.pct}%`);
process.exit(falla ? 1 : 0);
