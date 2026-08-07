/**
 * umbrales.mjs — Umbrales de pase/fallo para las pruebas de carga realistas
 * (carga.mjs y carga-frontend.mjs). Hace que el script salga con código ≠ 0
 * si no se cumplen, para usarlas como gate en CI nocturno.
 *
 * Todos los umbrales se overridean por env:
 *   UMBRAL_ERR_RATE        (def 1.0)   % máximo de error por etapa
 *   UMBRAL_P95_BUSQUEDA_MS (def 1500)  p95 máximo de las búsquedas
 *   UMBRAL_P95_LEY_MS      (def 500)   p95 máximo del detalle de ley
 *   UMBRAL_THROUGHPUT_PCT  (def 95)    % del caudal ofrecido que hay que sostener
 */

const num = (v, d) => { const n = parseFloat(v); return Number.isFinite(n) ? n : d; };

export const UMBRALES = {
  errRate: num(process.env.UMBRAL_ERR_RATE, 1.0),
  p95Busqueda: num(process.env.UMBRAL_P95_BUSQUEDA_MS, 1500),
  p95Ley: num(process.env.UMBRAL_P95_LEY_MS, 500),
  throughputPct: num(process.env.UMBRAL_THROUGHPUT_PCT, 95),
};

/**
 * Evalúa el `out` de una corrida contra los umbrales.
 * `etapas`: [{ nombre, tipo }] con tipo ∈ 'busqueda' | 'ley' (elige el p95 límite).
 * Devuelve { pasa, checks }.
 */
export function evaluar(out, etapas) {
  const checks = [];
  const add = (nombre, ok, real, limite, op, unidad) =>
    checks.push({ nombre, ok, real, limite, op, unidad });

  for (const { nombre, tipo } of etapas) {
    const e = out[nombre];
    if (!e) continue;
    const p95Lim = tipo === "ley" ? UMBRALES.p95Ley : UMBRALES.p95Busqueda;
    add(`${nombre}.errRate`, e.errRate <= UMBRALES.errRate, e.errRate, UMBRALES.errRate, "≤", "%");
    add(`${nombre}.p95`, e.p95 <= p95Lim, e.p95, p95Lim, "≤", "ms");
  }

  // Throughput: búsquedas/min sostenidas vs. el caudal ofrecido (USUARIOS/DURACION).
  const usuarios = out.config?.USUARIOS;
  const duracion = out.config?.DURACION_S;
  const real = out.throughput?.busquedasPorMin;
  if (usuarios > 0 && duracion > 0 && real != null) {
    const ofrecido = (usuarios / duracion) * 60;
    const minimo = +(ofrecido * UMBRALES.throughputPct / 100).toFixed(0);
    add("throughput.busquedasPorMin", real >= minimo, real, minimo, "≥", "/min");
  }

  return { pasa: checks.every((c) => c.ok), checks };
}

/** Imprime el veredicto y devuelve el código de salida (0 pasa, 1 falla). */
export function veredicto(out, etapas) {
  const { pasa, checks } = evaluar(out, etapas);
  console.log("\n────────── UMBRALES ──────────");
  for (const c of checks) {
    console.log(`  ${c.ok ? "✓" : "✗"} ${c.nombre}: ${c.real} ${c.op} ${c.limite} ${c.unidad}`);
  }
  console.log(pasa
    ? "\n✅ PASA — todos los umbrales dentro de lo esperado."
    : "\n❌ FALLA — uno o más umbrales superados (ver arriba).");
  return pasa ? 0 : 1;
}
