/**
 * evaluar.ts
 * ──────────────────────────────────────────────────────────
 * Núcleo puro del evaluador de ranking: corre el set golden
 * contra una función de búsqueda inyectada y reporta en qué
 * puesto salió la ley esperada (línea base del ranking).
 *
 * No importa nada de HTTP ni DB: el mismo núcleo lo reusan el
 * script de terminal (scripts/eval-ranking.ts), los tests (con
 * una `buscar` falsa) y, más adelante, el endpoint del panel.
 * ──────────────────────────────────────────────────────────
 */
import type { GoldenEntry } from "./golden.js";

/** Devuelve fuente_ids ORDENADOS por relevancia (mejor primero). */
export type BuscarFn = (q: string) => Promise<string[]>;

export type ResultadoEval = {
  q: string;
  esperado: string;
  /** Posición 1-based del `esperado` en los fuente_ids devueltos por `buscar`; `null` si no apareció. */
  puesto: number | null;
  enTopK: boolean;
};

export type ResumenEval = {
  resultados: ResultadoEval[];
  /** Cuántas entradas cumplieron enTopK. */
  enTopK: number;
  /** Cantidad de entradas del golden. */
  total: number;
  precisionTopK: number;
};

export async function evaluarGolden(
  golden: GoldenEntry[],
  buscar: BuscarFn,
  topK = 5,
): Promise<ResumenEval> {
  const resultados: ResultadoEval[] = [];

  // Secuencial a propósito: en el runner real esto pega contra la API y no
  // queremos martillarla con requests en paralelo.
  for (const entrada of golden) {
    const ids = await buscar(entrada.q);
    const idx = ids.indexOf(entrada.esperado);
    const puesto = idx === -1 ? null : idx + 1;
    const enTopK = puesto !== null && puesto <= topK;
    resultados.push({ q: entrada.q, esperado: entrada.esperado, puesto, enTopK });
  }

  const enTopK = resultados.filter((r) => r.enTopK).length;
  const total = golden.length;
  const precisionTopK = total === 0 ? 0 : enTopK / total;

  return { resultados, enTopK, total, precisionTopK };
}
