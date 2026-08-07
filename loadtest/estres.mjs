/**
 * estres.mjs — Test de techo (closed-loop) para encontrar saturación.
 * ────────────────────────────────────────────────────────────────
 * CONCURRENCIA workers en paralelo, cada uno en bucle cerrado (sin
 * think time): busca y abre 1-2 leyes, lo más rápido posible, durante
 * DURACION_S. Reporta RPS sostenido y latencias. Subiendo CONCURRENCIA
 * se ve dónde aparece el cuello (pool=10, embedding single-thread).
 *
 *   CONCURRENCIA=50 DURACION_S=15 node loadtest/estres.mjs
 */
const BASE_URL = process.env.BASE_URL ?? "http://localhost:4100";
const CONCURRENCIA = parseInt(process.env.CONCURRENCIA ?? "50", 10);
const DURACION_S = parseInt(process.env.DURACION_S ?? "15", 10);
const TIMEOUT_MS = parseInt(process.env.TIMEOUT_MS ?? "30000", 10);
// Variedad de queries: DISTINCT = cuántas distintas se usan; ZIPF = sesgo de
// popularidad (0 = uniforme/peor caso para la caché; ~1 = realista: pocas
// populares + cola larga). Más variedad => más miss de caché => techo más real.
const DISTINCT = parseInt(process.env.DISTINCT ?? "600", 10);
const ZIPF = parseFloat(process.env.ZIPF ?? "1.0");

/**
 * Genera un pool grande y variado de consultas legales reales combinando
 * temas + matices (+ a veces año o nº de ley), tal como escribiría un
 * abogado o ciudadano. Determinístico (mismo set en cada corrida).
 */
function generarPool() {
  const temas = [
    "despido", "despido indirecto", "indemnización por despido", "licencia por maternidad",
    "licencia por paternidad", "accidente de trabajo", "enfermedad profesional", "horas extras",
    "aguinaldo", "salario vacacional", "seguro de paro", "acoso laboral", "acoso sexual",
    "teletrabajo", "trabajo doméstico", "tercerización laboral", "negociación colectiva",
    "fuero sindical", "arrendamiento de vivienda", "arrendamiento rural", "desalojo",
    "promesa de compraventa", "hipoteca", "prenda", "propiedad horizontal", "usucapión",
    "pensión alimenticia", "tenencia de menores", "régimen de visitas", "divorcio",
    "adopción", "violencia doméstica", "violencia de género", "unión concubinaria",
    "sucesión", "herencia", "testamento", "curatela", "interdicción",
    "impuesto a la renta", "IRPF", "IVA", "impuesto al patrimonio", "defraudación tributaria",
    "exoneración tributaria", "zona franca", "sociedades anónimas", "sociedades de hecho",
    "concurso de acreedores", "quiebra", "marcas", "patentes", "derechos de autor",
    "defensa del consumidor", "cláusulas abusivas", "protección de datos personales",
    "habeas data", "responsabilidad penal del adolescente", "lavado de activos",
    "estupefacientes", "regulación de la marihuana", "porte de armas", "violencia en el deporte",
    "expropiación", "servidumbre", "medio ambiente", "evaluación de impacto ambiental",
    "ordenamiento territorial", "acceso a la información pública", "transparencia",
    "jubilación", "jubilación anticipada", "pensión por invalidez", "BPS aportes",
    "contrato de trabajo", "rescisión de contrato", "daños y perjuicios", "responsabilidad civil",
    "prescripción de deudas", "cheque sin fondos", "pagaré", "ejecución hipotecaria",
  ];
  const matices = [
    "", "plazo", "requisitos", "monto", "cálculo", "sanción", "multa", "prescripción",
    "reglamentación", "derogación", "reforma", "excepciones", "procedimiento", "recurso",
    "qué dice la ley sobre", "cómo se calcula", "cuánto corresponde por", "derechos del trabajador en",
  ];
  const set = new Set();
  for (const t of temas) {
    set.add(t);
    for (const m of matices) if (m) set.add(`${m} ${t}`.trim());
  }
  // Algunas con año / número de ley (ejercitan el pre-parser).
  for (let a = 2015; a <= 2025; a++) set.add(`reforma laboral ${a}`);
  for (const n of [16060, 17250, 18387, 19121, 19580, 19889, 20075]) set.add(`ley ${n}`);
  return [...set].slice(0, DISTINCT);
}

const POOL = generarPool();

/** Índice con sesgo Zipf (rank 0 el más popular). ZIPF=0 => uniforme. */
function indiceZipf(n) {
  if (ZIPF <= 0) return Math.floor(Math.random() * n);
  // muestreo por ley de potencia: pequeños índices mucho más probables
  const u = Math.random();
  const idx = Math.floor(n * Math.pow(u, Math.exp(ZIPF)));
  return Math.min(n - 1, idx);
}
const pickQuery = () => POOL[indiceZipf(POOL.length)];
const queriesEmitidas = new Set();
const M = { busqueda: { ms: [], err: 0 }, ley: { ms: [], err: 0 } };
let inflight = 0, inflightMax = 0, fallbackIds = [];

async function pedir(etapa, url) {
  inflight++; if (inflight > inflightMax) inflightMax = inflight;
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  const t0 = performance.now();
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    const body = await res.json().catch(() => null);
    M[etapa].ms.push(performance.now() - t0);
    if (!res.ok) M[etapa].err++;
    return { ok: res.ok, body };
  } catch (e) {
    M[etapa].ms.push(performance.now() - t0);
    M[etapa].err++;
    return { ok: false, body: null };
  } finally { clearTimeout(t); inflight--; }
}

async function worker(deadline) {
  while (Date.now() < deadline) {
    const q = pickQuery();
    queriesEmitidas.add(q);
    const r = await pedir("busqueda", `${BASE_URL}/api/buscar/articulos?q=${encodeURIComponent(q)}&pageSize=10`);
    let ids = r.ok && r.body?.data?.length ? [...new Set(r.body.data.map(x => x.fuente_id))] : fallbackIds;
    const n = Math.random() < 0.6 ? 2 : 1;
    for (let i = 0; i < n && i < ids.length; i++)
      await pedir("ley", `${BASE_URL}/api/leyes/${encodeURIComponent(ids[i])}`);
  }
}
function pct(s, p) { return s.length ? s[Math.min(s.length - 1, Math.ceil(p / 100 * s.length) - 1)] : 0; }
function resu(e) {
  const s = [...e.ms].sort((a, b) => a - b);
  return { req: s.length, err: e.err, avg: +(s.reduce((a, b) => a + b, 0) / (s.length || 1)).toFixed(1),
    p50: +pct(s, 50).toFixed(1), p95: +pct(s, 95).toFixed(1), p99: +pct(s, 99).toFixed(1), max: +(s.at(-1) ?? 0).toFixed(1) };
}

(async () => {
  console.log(`▶ Estrés: ${CONCURRENCIA} workers x ${DURACION_S}s contra ${BASE_URL} — pool=${POOL.length} queries, ZIPF=${ZIPF}`);
  try { const ls = await fetch(`${BASE_URL}/api/leyes?pageSize=100`).then(r => r.json()); fallbackIds = (ls.data ?? []).map(x => x.fuente_id); } catch {}
  const t0 = Date.now(), deadline = t0 + DURACION_S * 1000;
  await Promise.all(Array.from({ length: CONCURRENCIA }, () => worker(deadline)));
  const totalS = (Date.now() - t0) / 1000;
  const total = M.busqueda.ms.length + M.ley.ms.length;
  const out = { CONCURRENCIA, DURACION_S, inflightMax, reqTotal: total,
    poolDistintas: POOL.length, ZIPF, queriesUnicasEmitidas: queriesEmitidas.size,
    reqPorSeg: +(total / totalS).toFixed(1), busquedasPorMin: +(60 * M.busqueda.ms.length / totalS).toFixed(0),
    busqueda: resu(M.busqueda), ley: resu(M.ley) };
  console.log(JSON.stringify(out, null, 2));
})();
