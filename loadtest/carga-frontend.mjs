/**
 * carga-frontend.mjs — Prueba de carga reproduciendo el flujo REAL del
 * frontend hermano (../app, SPA Vite+Preact).
 * ────────────────────────────────────────────────────────────────
 * La app es un SPA: el navegador pega directo a la API (no hay SSR ni
 * BFF), así que "la prueba desde el aplicativo" = reproducir fielmente
 * las llamadas HTTP que hace la app. Mapeadas desde ../app/src/data/
 * buscar.ts y ../app/src/pages/{Buscador,Norma}.tsx:
 *
 *   1. Búsqueda — scope POR DEFECTO 'leyes':
 *        GET /api/buscar/leyes?q=...&page=1&pageSize=20      (FTS puro)
 *      una fracción de usuarios usa la pestaña 'artículos':
 *        GET /api/buscar/articulos?q=...&page=1&pageSize=20  (FTS+semántica)
 *   2. Abrir 1-2 normativas (click en una card → página Norma):
 *        GET /api/leyes/:fuenteId
 *
 * Mismo modelo de llegada abierto y think time que carga.mjs.
 *
 * Uso:
 *   node loadtest/carga-frontend.mjs                     # contra VITE_API_URL (4000)
 *   BASE_URL=http://localhost:4100 USUARIOS=1500 node loadtest/carga-frontend.mjs
 *
 * Variables: BASE_URL, USUARIOS (1500), DURACION_S (60),
 *   PCT_ARTICULOS (25 = % de búsquedas en la pestaña artículos),
 *   ZIPF (1.0), THINK_MIN_MS/THINK_MAX_MS, TIMEOUT_MS.
 */

const BASE_URL = process.env.BASE_URL ?? "http://localhost:4000"; // VITE_API_URL de ../app/.env
const USUARIOS = parseInt(process.env.USUARIOS ?? "1500", 10);
const DURACION_S = parseInt(process.env.DURACION_S ?? "60", 10);
const PCT_ARTICULOS = parseInt(process.env.PCT_ARTICULOS ?? "25", 10);
const ZIPF = parseFloat(process.env.ZIPF ?? "1.0");
const THINK_MIN_MS = parseInt(process.env.THINK_MIN_MS ?? "300", 10);
const THINK_MAX_MS = parseInt(process.env.THINK_MAX_MS ?? "900", 10);
const TIMEOUT_MS = parseInt(process.env.TIMEOUT_MS ?? "30000", 10);
const PAGE_SIZE = 20; // el frontend usa pageSize=20 (PAGE_SIZE en Buscador.tsx)

// Pool variado de consultas legales (incluye los EJEMPLOS reales de la app).
function generarPool() {
  const ejemplos = [
    "inquilino que no paga el alquiler", "violencia de género medidas cautelares",
    "normas sobre el campo después de 2015", "ley 19.889",
  ];
  const temas = [
    "despido", "despido indirecto", "indemnización por despido", "licencia por maternidad",
    "accidente de trabajo", "horas extras", "aguinaldo", "seguro de paro", "acoso laboral",
    "teletrabajo", "trabajo doméstico", "negociación colectiva", "arrendamiento de vivienda",
    "desalojo", "hipoteca", "propiedad horizontal", "pensión alimenticia", "tenencia de menores",
    "divorcio", "adopción", "violencia doméstica", "unión concubinaria", "herencia", "testamento",
    "impuesto a la renta", "IRPF", "IVA", "defraudación tributaria", "sociedades anónimas",
    "concurso de acreedores", "marcas", "patentes", "defensa del consumidor",
    "protección de datos personales", "responsabilidad penal del adolescente", "lavado de activos",
    "regulación de la marihuana", "expropiación", "medio ambiente", "acceso a la información pública",
    "jubilación", "jubilación anticipada", "pensión por invalidez", "daños y perjuicios",
    "prescripción de deudas", "cheque sin fondos", "contrato de trabajo",
  ];
  const matices = ["", "plazo", "requisitos", "monto", "sanción", "qué dice la ley sobre",
    "cómo se calcula", "cuánto corresponde por", "derechos del trabajador en"];
  const set = new Set(ejemplos);
  for (const t of temas) { set.add(t); for (const m of matices) if (m) set.add(`${m} ${t}`); }
  for (let a = 2015; a <= 2025; a++) set.add(`reforma laboral ${a}`);
  for (const n of [16060, 17250, 18387, 19121, 19580, 19889]) set.add(`ley ${n}`);
  return [...set];
}
const POOL = generarPool();
function pickQuery() {
  if (ZIPF <= 0) return POOL[Math.floor(Math.random() * POOL.length)];
  const idx = Math.floor(POOL.length * Math.pow(Math.random(), Math.exp(ZIPF)));
  return POOL[Math.min(POOL.length - 1, idx)];
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rnd = (min, max) => Math.floor(min + Math.random() * (max - min));

function nuevaEtapa() { return { ms: [], ok: 0, err: 0, status: {}, errores: {} }; }
const M = { buscarLeyes: nuevaEtapa(), buscarArticulos: nuevaEtapa(), ley: nuevaEtapa() };
let inflight = 0, inflightMax = 0, usuariosOk = 0, usuariosErr = 0, fallbackIds = [];

async function pedir(etapa, url) {
  inflight++; if (inflight > inflightMax) inflightMax = inflight;
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  const t0 = performance.now();
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    M[etapa].ms.push(performance.now() - t0);
    M[etapa].status[res.status] = (M[etapa].status[res.status] ?? 0) + 1;
    if (res.ok) M[etapa].ok++; else M[etapa].err++;
    const body = await res.json().catch(() => null);
    return { ok: res.ok, status: res.status, body };
  } catch (e) {
    M[etapa].ms.push(performance.now() - t0);
    M[etapa].err++;
    const k = e.name === "AbortError" ? "timeout" : (e.cause?.code || e.message);
    M[etapa].errores[k] = (M[etapa].errores[k] ?? 0) + 1;
    return { ok: false, status: 0, body: null };
  } finally { clearTimeout(t); inflight--; }
}

async function sesionUsuario() {
  const q = pickQuery();
  const usaArticulos = Math.random() * 100 < PCT_ARTICULOS;
  const etapa = usaArticulos ? "buscarArticulos" : "buscarLeyes";
  const endpoint = usaArticulos ? "articulos" : "leyes";
  const r = await pedir(etapa, `${BASE_URL}/api/buscar/${endpoint}?q=${encodeURIComponent(q)}&page=1&pageSize=${PAGE_SIZE}`);

  let ids = (r.ok && r.body?.data?.length) ? [...new Set(r.body.data.map((x) => x.fuente_id))] : fallbackIds;
  if (ids.length === 0) { (r.ok ? usuariosOk++ : usuariosErr++); return; }

  await sleep(rnd(THINK_MIN_MS, THINK_MAX_MS));
  const cuantas = Math.random() < 0.6 ? 2 : 1;
  let todoOk = r.ok;
  for (let i = 0; i < cuantas && i < ids.length; i++) {
    const rl = await pedir("ley", `${BASE_URL}/api/leyes/${encodeURIComponent(ids[i])}`);
    todoOk = todoOk && rl.ok;
    if (i < cuantas - 1) await sleep(rnd(150, 500));
  }
  if (todoOk) usuariosOk++; else usuariosErr++;
}

function pct(s, p) { return s.length ? s[Math.min(s.length - 1, Math.ceil(p / 100 * s.length) - 1)] : 0; }
function resu(e) {
  const s = [...e.ms].sort((a, b) => a - b);
  const sum = s.reduce((a, b) => a + b, 0);
  return { requests: s.length, ok: e.ok, err: e.err,
    errRate: s.length ? +(100 * e.err / s.length).toFixed(2) : 0,
    avg: +(sum / (s.length || 1)).toFixed(1), p50: +pct(s, 50).toFixed(1),
    p95: +pct(s, 95).toFixed(1), p99: +pct(s, 99).toFixed(1), max: +(s.at(-1) ?? 0).toFixed(1),
    status: e.status, errores: e.errores };
}

async function main() {
  console.log(`▶ Carga FRONTEND (../app): ${USUARIOS} usuarios en ${DURACION_S}s contra ${BASE_URL}`);
  console.log(`  scope: ${100 - PCT_ARTICULOS}% leyes / ${PCT_ARTICULOS}% artículos · pageSize=${PAGE_SIZE} · pool=${POOL.length} queries (ZIPF=${ZIPF})`);
  try {
    const h = await fetch(`${BASE_URL}/health`).then((r) => r.json());
    if (!h.ok) throw new Error("health no ok");
  } catch (e) {
    console.error(`✗ No responde ${BASE_URL}/health — ¿está levantada la API?`, e.message);
    process.exit(1);
  }
  try {
    const ls = await fetch(`${BASE_URL}/api/leyes?pageSize=100`).then((r) => r.json());
    fallbackIds = (ls.data ?? []).map((x) => x.fuente_id);
  } catch {}

  const intervaloMs = (DURACION_S * 1000) / USUARIOS;
  const t0 = Date.now();
  const pendientes = [];
  for (let i = 0; i < USUARIOS; i++) {
    const espera = t0 + i * intervaloMs - Date.now();
    if (espera > 0) await sleep(espera);
    pendientes.push(sesionUsuario());
    if ((i + 1) % 250 === 0)
      console.log(`  …lanzados ${i + 1}/${USUARIOS} (${((Date.now() - t0) / 1000).toFixed(0)}s, inflight=${inflight}, max=${inflightMax})`);
  }
  await Promise.all(pendientes);
  const totalS = (Date.now() - t0) / 1000;
  const reqBusqueda = M.buscarLeyes.ms.length + M.buscarArticulos.ms.length;

  const out = {
    config: { BASE_URL, USUARIOS, DURACION_S, PCT_ARTICULOS, ZIPF, PAGE_SIZE },
    duracionRealS: +totalS.toFixed(1),
    usuarios: { ok: usuariosOk, err: usuariosErr },
    concurrenciaMax: inflightMax,
    throughput: {
      reqTotal: reqBusqueda + M.ley.ms.length,
      reqPorSeg: +((reqBusqueda + M.ley.ms.length) / totalS).toFixed(1),
      busquedasPorMin: +(60 * reqBusqueda / totalS).toFixed(0),
    },
    buscarLeyes: resu(M.buscarLeyes),
    buscarArticulos: resu(M.buscarArticulos),
    ley: resu(M.ley),
  };
  console.log("\n══════════ RESULTADO (flujo frontend) ══════════");
  console.log(JSON.stringify(out, null, 2));

  const fs = await import("node:fs");
  const dir = new URL("./resultados/", import.meta.url);
  fs.mkdirSync(dir, { recursive: true });
  const f = new URL(`./resultados/frontend-${new Date().toISOString().replace(/[:.]/g, "-")}.json`, import.meta.url);
  fs.writeFileSync(f, JSON.stringify(out, null, 2));
  console.log(`\n💾 ${f.pathname}`);

  // Veredicto de umbrales: sale con código ≠ 0 si no se cumplen (gate de CI).
  const { veredicto } = await import("./umbrales.mjs");
  process.exit(veredicto(out, [
    { nombre: "buscarLeyes", tipo: "busqueda" },
    { nombre: "buscarArticulos", tipo: "busqueda" },
    { nombre: "ley", tipo: "ley" },
  ]));
}
main();
