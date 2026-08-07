/**
 * carga.mjs — Prueba de carga del API de Uruleyes (sin dependencias).
 * ────────────────────────────────────────────────────────────────
 * Modelo "lo más parecido a la vida real": un caudal de usuarios entra
 * distribuido a lo largo de DURACION_S (modelo de llegada abierto, no
 * un lote sincronizado). Cada usuario:
 *   1. hace UNA búsqueda  (GET /api/buscar/articulos?q=...)
 *   2. "lee" los resultados (think time)
 *   3. abre 1 o 2 normativas (GET /api/leyes/:fuenteId)
 *
 * Mide por etapa (busqueda / ley): latencia p50/p90/p95/p99, min/max/avg,
 * throughput, tasa de error, desglose de status. Y la concurrencia máxima.
 *
 * Uso:
 *   node loadtest/carga.mjs
 *   BASE_URL=http://localhost:4100 USUARIOS=1500 DURACION_S=60 node loadtest/carga.mjs
 *
 * Variables:
 *   BASE_URL    (def http://localhost:4100)
 *   USUARIOS    (def 1500)   usuarios totales que entran en la ventana
 *   DURACION_S  (def 60)     ventana de llegada en segundos
 *   THINK_MIN_MS/THINK_MAX_MS (def 300/900) pausa entre búsqueda y abrir ley
 *   TIMEOUT_MS  (def 30000)  timeout por request
 *   PAGE_SIZE   (def 10)     tamaño de página en la búsqueda
 */

const BASE_URL = process.env.BASE_URL ?? "http://localhost:4100";
const USUARIOS = parseInt(process.env.USUARIOS ?? "1500", 10);
const DURACION_S = parseInt(process.env.DURACION_S ?? "60", 10);
const THINK_MIN_MS = parseInt(process.env.THINK_MIN_MS ?? "300", 10);
const THINK_MAX_MS = parseInt(process.env.THINK_MAX_MS ?? "900", 10);
const TIMEOUT_MS = parseInt(process.env.TIMEOUT_MS ?? "30000", 10);
const PAGE_SIZE = parseInt(process.env.PAGE_SIZE ?? "10", 10);

// Consultas realistas de un abogado / ciudadano uruguayo: conceptuales,
// coloquiales, con número de ley, con fechas, con typos.
const QUERIES = [
  "despido indirecto", "licencia por maternidad", "accidente de trabajo",
  "arrendamiento de vivienda", "pensión alimenticia", "violencia de género",
  "impuesto a la renta de las personas físicas", "teletrabajo",
  "acoso laboral", "seguro de paro", "indemnización por despido",
  "adopción de menores", "tenencia compartida", "régimen de visitas",
  "prescripción de deudas", "defensa del consumidor", "ley 19889",
  "ley 18387 concursos", "protección de datos personales",
  "responsabilidad penal del adolescente", "lavado de activos",
  "marihuana regulación", "matrimonio igualitario", "interrupción del embarazo",
  "jubilación anticipada", "trabajo doméstico", "salario mínimo nacional",
  "después de 2020 teletrabajo", "ley de presupuesto 2025",
  "contrato de arrendamiento rural", "expropiación", "habeas data",
  "despdio sin causa", "jenero violencia", "inquilino desalojo",
  "horas extras", "aguinaldo", "licencia sindical",
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rnd = (min, max) => Math.floor(min + Math.random() * (max - min));
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];

// ── Métricas ────────────────────────────────────────────────────
function nuevaEtapa() {
  return { ms: [], ok: 0, err: 0, status: {}, errores: {} };
}
const M = { busqueda: nuevaEtapa(), ley: nuevaEtapa() };
let inflight = 0, inflightMax = 0;
let usuariosOk = 0, usuariosErr = 0;

async function pedir(etapa, url) {
  inflight++; if (inflight > inflightMax) inflightMax = inflight;
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  const t0 = performance.now();
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    const dt = performance.now() - t0;
    M[etapa].ms.push(dt);
    M[etapa].status[res.status] = (M[etapa].status[res.status] ?? 0) + 1;
    if (res.ok) M[etapa].ok++; else M[etapa].err++;
    const body = await res.json().catch(() => null); // drena el cuerpo
    return { ok: res.ok, status: res.status, body, dt };
  } catch (e) {
    const dt = performance.now() - t0;
    M[etapa].ms.push(dt);
    M[etapa].err++;
    const k = e.name === "AbortError" ? "timeout" : (e.cause?.code || e.message);
    M[etapa].errores[k] = (M[etapa].errores[k] ?? 0) + 1;
    return { ok: false, status: 0, body: null, dt, error: k };
  } finally {
    clearTimeout(t);
    inflight--;
  }
}

let fallbackIds = [];

async function sesionUsuario() {
  // 1. Búsqueda
  const q = pick(QUERIES);
  const r = await pedir(
    "busqueda",
    `${BASE_URL}/api/buscar/articulos?q=${encodeURIComponent(q)}&pageSize=${PAGE_SIZE}`
  );

  // 2. De los resultados, elegir fuente_ids para "abrir"
  let ids = [];
  if (r.ok && r.body?.data?.length) {
    ids = [...new Set(r.body.data.map((x) => x.fuente_id))];
  }
  if (ids.length === 0) ids = fallbackIds;
  if (ids.length === 0) { (r.ok ? usuariosOk++ : usuariosErr++); return; }

  // 3. Think time + abrir 1 o 2 normativas
  await sleep(rnd(THINK_MIN_MS, THINK_MAX_MS));
  const cuantas = Math.random() < 0.6 ? 2 : 1; // mayoría consulta 2
  let todoOk = r.ok;
  for (let i = 0; i < cuantas && i < ids.length; i++) {
    const fid = ids[i];
    const rl = await pedir("ley", `${BASE_URL}/api/leyes/${encodeURIComponent(fid)}`);
    todoOk = todoOk && rl.ok;
    if (i < cuantas - 1) await sleep(rnd(150, 500));
  }
  if (todoOk) usuariosOk++; else usuariosErr++;
}

// ── Percentiles ─────────────────────────────────────────────────
function pct(sorted, p) {
  if (sorted.length === 0) return 0;
  const i = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[i];
}
function resumenEtapa(e) {
  const s = [...e.ms].sort((a, b) => a - b);
  const sum = s.reduce((a, b) => a + b, 0);
  return {
    requests: s.length, ok: e.ok, err: e.err,
    errRate: s.length ? +(100 * e.err / s.length).toFixed(2) : 0,
    avg: s.length ? +(sum / s.length).toFixed(1) : 0,
    min: +(s[0] ?? 0).toFixed(1), max: +(s[s.length - 1] ?? 0).toFixed(1),
    p50: +pct(s, 50).toFixed(1), p90: +pct(s, 90).toFixed(1),
    p95: +pct(s, 95).toFixed(1), p99: +pct(s, 99).toFixed(1),
    status: e.status, errores: e.errores,
  };
}

async function main() {
  console.log(`▶ Prueba de carga: ${USUARIOS} usuarios en ${DURACION_S}s contra ${BASE_URL}`);
  // Validar server y precargar ids de fallback
  try {
    const h = await fetch(`${BASE_URL}/health`).then((r) => r.json());
    if (!h.ok) throw new Error("health no ok");
  } catch (e) {
    console.error(`✗ No responde ${BASE_URL}/health — ¿está levantado el server?`, e.message);
    process.exit(1);
  }
  try {
    const ls = await fetch(`${BASE_URL}/api/leyes?pageSize=100`).then((r) => r.json());
    fallbackIds = (ls.data ?? []).map((x) => x.fuente_id);
  } catch {}

  const intervaloMs = (DURACION_S * 1000) / USUARIOS; // tiempo entre llegadas
  const t0 = Date.now();
  const pendientes = [];

  for (let i = 0; i < USUARIOS; i++) {
    const objetivo = t0 + i * intervaloMs;
    const espera = objetivo - Date.now();
    if (espera > 0) await sleep(espera);
    pendientes.push(sesionUsuario());
    if ((i + 1) % 250 === 0) {
      const seg = ((Date.now() - t0) / 1000).toFixed(0);
      console.log(`  …lanzados ${i + 1}/${USUARIOS} (${seg}s, inflight=${inflight}, max=${inflightMax})`);
    }
  }
  console.log(`  …esperando que terminen las sesiones en vuelo (inflight=${inflight})`);
  await Promise.all(pendientes);
  const totalS = (Date.now() - t0) / 1000;

  const out = {
    config: { BASE_URL, USUARIOS, DURACION_S, THINK_MIN_MS, THINK_MAX_MS, PAGE_SIZE, TIMEOUT_MS },
    duracionRealS: +totalS.toFixed(1),
    usuarios: { ok: usuariosOk, err: usuariosErr },
    concurrenciaMax: inflightMax,
    throughput: {
      reqTotal: M.busqueda.ms.length + M.ley.ms.length,
      reqPorSeg: +((M.busqueda.ms.length + M.ley.ms.length) / totalS).toFixed(1),
      busquedasPorMin: +(60 * M.busqueda.ms.length / totalS).toFixed(0),
    },
    busqueda: resumenEtapa(M.busqueda),
    ley: resumenEtapa(M.ley),
  };

  console.log("\n══════════ RESULTADO ══════════");
  console.log(JSON.stringify(out, null, 2));

  const fs = await import("node:fs");
  const dir = new URL("./resultados/", import.meta.url);
  fs.mkdirSync(dir, { recursive: true });
  const f = new URL(`./resultados/run-${new Date().toISOString().replace(/[:.]/g, "-")}.json`, import.meta.url);
  fs.writeFileSync(f, JSON.stringify(out, null, 2));
  console.log(`\n💾 ${f.pathname}`);

  // Veredicto de umbrales: sale con código ≠ 0 si no se cumplen (gate de CI).
  const { veredicto } = await import("./umbrales.mjs");
  process.exit(veredicto(out, [
    { nombre: "busqueda", tipo: "busqueda" },
    { nombre: "ley", tipo: "ley" },
  ]));
}

main();
