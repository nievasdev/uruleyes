/**
 * eval-fragmento.ts
 * ──────────────────────────────────────────────────────────
 * Runner de terminal del set de consultas (src/eval/consultas-
 * fragmento.ts): pega contra el canal interno
 * /api/admin/buscar/leyes (NO loguea en busquedas_log) para cada
 * query, corre medirResaltado y muestra qué porcentaje del top-K
 * trae el término resaltado (<b>) en su `fragmento`.
 *
 * Sin AB_URL_B: medición simple contra AB_URL_A.
 * Con AB_URL_B: compara las dos (compararAB) e imprime mejoró/
 * empeoró/igual por consulta + resumen. Exit codes: 1 = hubo
 * regresiones, 2 = falta ADMIN_KEY, 3 = la medición no llegó a
 * concluir, 4 = el ranking cambió entre A y B (la comparación de
 * fragmentos deja de ser válida) — son cosas distintas, ver
 * scripts/ab-fragmento.sh, que orquesta los dos servers.
 *
 * Este runner NO mide latencia: levantar los dos servers en paralelo para
 * cronometrarlos resultó inválido (cada uno sostiene ~2,4 GB de RSS por las
 * arenas de onnxruntime del pool de embeddings, y compiten por memoria — se
 * vieron los tiempos de A y B darse vuelta a mitad de corrida). La latencia
 * se mide aparte, ad-hoc con `psql` y SQL directo (ver docs/technical/runbooks/ab-fragment.md).
 *
 * Uso:
 *   ADMIN_KEY=... npx tsx scripts/eval-fragmento.ts
 *   ADMIN_KEY=... AB_URL_B=http://127.0.0.1:4002 npx tsx scripts/eval-fragmento.ts
 *
 * Variables de entorno:
 *   AB_URL_A       base del lado A / nuevo (default http://127.0.0.1:4001)
 *   AB_URL_B       base del lado B / viejo, opcional (si falta, medición simple)
 *   ADMIN_KEY      clave del canal interno /api/admin/* (obligatoria)
 *   EVAL_TOP_K     top-K a considerar (default 5)
 * ──────────────────────────────────────────────────────────
 */
import { CONSULTAS_FRAGMENTO } from "../src/eval/consultas-fragmento.js";
import {
  medirResaltado,
  compararAB,
  type BuscarFragmentosFn,
  type ResultadoBusqueda,
  type Medicion,
} from "../src/eval/fragmento.js";

const URL_A = process.env.AB_URL_A ?? "http://127.0.0.1:4001";
const URL_B = process.env.AB_URL_B;
const ADMIN_KEY = process.env.ADMIN_KEY ?? "";
const EVAL_TOP_K_RAW = process.env.EVAL_TOP_K ?? "5";
const TOP_K = Number(EVAL_TOP_K_RAW);

if (!ADMIN_KEY) {
  // exit 2 = entorno mal preparado, NO "hubo regresiones" (que es el 1).
  // Este camino solo se alcanza corriendo el runner a mano: ab-fragmento.sh ya
  // valida la ADMIN_KEY antes de levantar los servers.
  console.error("Falta ADMIN_KEY en el entorno");
  process.exit(2);
}

// `Number("")` da 0 y `Number("cinco")` da NaN — sin validar, `slice(0, TOP_K)` más abajo
// queda en `slice(0, 0)` o `slice(0, NaN)` (ambos devuelven `[]`) y el harness terminaría
// "midiendo" cero resultados en silencio. Exit 2 (entorno mal preparado), no 3: acá el
// harness ni siquiera llegó a arrancar la medición.
if (!Number.isInteger(TOP_K) || TOP_K < 1) {
  console.error(`EVAL_TOP_K inválido: "${EVAL_TOP_K_RAW}" (tiene que ser un entero >= 1)`);
  process.exit(2);
}

/**
 * Throttle GLOBAL de todo el script. El canal interno está limitado a 60
 * req/min por IP (`crearRateLimitPorIp(60, 60_000)` en src/admin.ts), y con
 * AB_URL_B seteado el set se pega dos veces (A y B) — sin esto, la segunda
 * pasada se come un 429 a mitad de camino. En realidad cada lado corre en su
 * propio proceso node y `crearRateLimitPorIp` (src/middleware.ts) guarda los
 * contadores en un `Map` en memoria POR PROCESO, así que A y B tienen cada
 * uno su propio presupuesto de 60/min — no lo comparten. Aplicar el espaciado
 * sobre el TOTAL de requests (en vez de por lado) deja el throttle ~2× más
 * conservador de lo necesario. Se deja así a propósito: el costo es tiempo de
 * corrida, y el harness tiene que ser confiable antes que rápido — un 429 a
 * mitad de camino invalida la corrida entera.
 */
const MARGEN_REQ_POR_MIN = 50; // 60 es el techo real; dejamos aire.
const ESPACIADO_MS = Math.ceil(60_000 / MARGEN_REQ_POR_MIN);
let proximoPermitido = 0;

async function esperarTurno() {
  const ahora = Date.now();
  const espera = Math.max(0, proximoPermitido - ahora);
  proximoPermitido = Math.max(ahora, proximoPermitido) + ESPACIADO_MS;
  if (espera > 0) await new Promise((r) => setTimeout(r, espera));
}

/** El request pelado a /api/admin/buscar/leyes, sin el throttle (lo aplica crearBuscar). */
async function pedir(base: string, q: string): Promise<ResultadoBusqueda[]> {
  const res = await fetch(
    `${base}/api/admin/buscar/leyes?q=${encodeURIComponent(q)}&pageSize=20`,
    { headers: { "X-Admin-Key": ADMIN_KEY } },
  );
  if (!res.ok) {
    throw new Error(`GET /api/admin/buscar/leyes falló con status ${res.status} (q="${q}")`);
  }
  const json = (await res.json()) as { data?: ResultadoBusqueda[] };
  return json.data ?? [];
}

function crearBuscar(base: string): BuscarFragmentosFn {
  return async (q) => {
    await esperarTurno();
    return pedir(base, q);
  };
}

function imprimirMedicionSimple(medicion: Medicion, base: string) {
  console.log(`Evaluando resaltado de fragmento contra ${base} (top-${TOP_K})\n`);
  console.table(
    medicion.porConsulta.map((m) => ({
      q: m.q,
      resaltados: `${m.resaltados}/${m.considerados}`,
      conArticulo: m.conArticulo,
    })),
  );
  const porcentaje = (medicion.porcentaje * 100).toFixed(0);
  console.log(`\nTotal: ${medicion.resaltados}/${medicion.considerados} resaltados (${porcentaje}%)`);
}

// exit 0 ("TODO VERDE") es la señal que ab-fragmento.sh usa para autorizar el deploy, así
// que el script tiene que negarse a darla si en realidad no midió nada — típicamente la
// base contra la que se corrió no tiene el corpus esperado (0 candidatos para todas las
// consultas) y `considerados` queda en 0, con lo que TODAS las consultas caen en "igual"
// (0 == 0) y ninguna en "empeoro": el chequeo de regresiones pasaría de pura casualidad.
function verificarQueMidioAlgo(considerados: number, etiqueta: string) {
  if (considerados === 0) {
    console.error(
      `\n✗ La medición${etiqueta} no consideró NINGÚN resultado (considerados=0) — no se midió nada.\n` +
        `  Típicamente la base contra la que corrió no tiene el corpus esperado (0 candidatos\n` +
        `  para todas las consultas). El resultado NO es concluyente, no lo leas como "verde".`,
    );
    process.exit(3);
  }
}

async function main() {
  if (!URL_B) {
    const medicion = await medirResaltado(CONSULTAS_FRAGMENTO, crearBuscar(URL_A), TOP_K);
    imprimirMedicionSimple(medicion, URL_A);
    verificarQueMidioAlgo(medicion.considerados, "");
    return;
  }

  console.log(`Comparando A=${URL_A} vs B=${URL_B} (top-${TOP_K})\n`);

  const [medicionA, medicionB] = [
    await medirResaltado(CONSULTAS_FRAGMENTO, crearBuscar(URL_A), TOP_K),
    await medirResaltado(CONSULTAS_FRAGMENTO, crearBuscar(URL_B), TOP_K),
  ];
  verificarQueMidioAlgo(medicionA.considerados, " del lado A");
  verificarQueMidioAlgo(medicionB.considerados, " del lado B");

  const comparacion = compararAB(medicionA, medicionB);

  console.table(
    comparacion.porConsulta.map((c) => ({
      q: c.q,
      A: `${c.resaltadosA}/${c.consideradosA}`,
      B: `${c.resaltadosB}/${c.consideradosB}`,
      orden: c.mismoOrden ? "= igual" : "✗ CAMBIÓ",
      estado: c.estado === "mejoro" ? "✓ mejoró" : c.estado === "empeoro" ? "✗ empeoró" : "= igual",
    })),
  );

  console.log(
    `\nmejoraron ${comparacion.mejoraron} · empeoraron ${comparacion.empeoraron} · iguales ${comparacion.iguales}`,
  );
  if (comparacion.distintoOrden > 0) {
    console.log(`distintoOrden ${comparacion.distintoOrden}`);
  }
  console.log(
    `A (${URL_A}): ${(medicionA.porcentaje * 100).toFixed(0)}% — B (${URL_B}): ${(medicionB.porcentaje * 100).toFixed(0)}%`,
  );

  // Va ANTES del chequeo de regresiones: si el orden cambió, el veredicto de
  // fragmentos no significa nada (se estarían comparando resultados
  // distintos) y es lo que hay que reportar primero.
  if (comparacion.distintoOrden > 0) {
    console.log(
      `\n✗ El ranking CAMBIÓ en ${comparacion.distintoOrden} consulta(s) — el cambio NO es display-only.\n` +
        `  La comparación de fragmentos no es válida: se están comparando resultados distintos.`,
    );
    process.exit(4);
  }

  if (comparacion.empeoraron > 0) {
    console.log(`\n✗✗✗ ${comparacion.empeoraron} consulta(s) EMPEORARON — NO deployar sin revisar. ✗✗✗`);
    process.exit(1);
  }
}

// exit 3 y no 1: el 1 está reservado para "corrió bien y detectó regresiones".
// Un error acá significa que la medición NO concluyó, que es otra cosa —
// scripts/ab-fragmento.sh distingue los dos casos en su mensaje final.
// (Exit codes completos: 1 = regresiones, 2 = falta ADMIN_KEY, 3 = no
// concluyó, 4 = el ranking cambió.)
main().catch((err) => {
  console.error(err);
  process.exit(3);
});
