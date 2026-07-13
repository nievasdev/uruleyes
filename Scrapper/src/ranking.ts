/**
 * ranking.ts
 * ──────────────────────────────────────────────────────────
 * Fusión de candidatos para la búsqueda híbrida de artículos.
 * Puro (sin DB ni Express) para poder testearlo en unidad: el
 * handler de /api/buscar/articulos arma las dos listas de ids
 * (FTS y semántica) y delega acá la fusión y el orden final.
 * ──────────────────────────────────────────────────────────
 */

export type Origen = "fts" | "semantica" | "ambos";

export interface ResultadoFusion {
  /** Ids ordenados por score RRF descendente: la lista COMPLETA navegable. */
  ordenados: number[];
  /** Origen de cada id (FTS, semántica, o ambas ramas) para marcarlo en la UI. */
  origen: Map<number, Origen>;
}

export interface OpcionesRRF {
  /** Constante k de Reciprocal Rank Fusion. */
  k: number;
  /** Peso de la rama semántica (la FTS pesa 1). <1 = complementa, no compite. */
  pesoSemantica: number;
  /**
   * Ids cuyo score fusionado se multiplica por factorPenalizacion (artículos
   * de normas derogadas): los hunde respecto de los no penalizados sin
   * sacarlos de la lista. Si falta (o el factor), no se penaliza nada.
   */
  penalizados?: Set<number>;
  /** Factor <1 aplicado al score de los ids penalizados (default 1 = no-op). */
  factorPenalizacion?: number;
  /**
   * Boost por feedback de relevancia (id → factor >1 que multiplica el score
   * fusionado): simétrico a `penalizados`/`factorPenalizacion` pero en la
   * dirección contraria — artículos que usuarios marcaron como relevantes
   * para queries similares suben en vez de hundirse. Si falta (o el factor
   * de un id es <= 1), no se promueve nada.
   */
  promovidos?: Map<number, number>;
}

/**
 * Reciprocal Rank Fusion de dos listas de ids ya ordenadas por relevancia.
 *
 *   score(id) = Σ_rama  peso_rama / (k + posición_en_la_rama)
 *
 * Un id que aparece en ambas ramas suma las dos contribuciones (y queda
 * marcado "ambos"). El desempate por inserción mantiene estable el orden
 * cuando hay scores iguales. La lista resultante es completa: el handler
 * la pagina con slice(offset, offset+pageSize), así que toda página es
 * alcanzable (no se trunca a un tope arbitrario).
 */
export function fusionarRRF(
  ftsIds: number[],
  semIds: number[],
  opts: OpcionesRRF,
): ResultadoFusion {
  const score = new Map<number, number>();
  const origen = new Map<number, Origen>();

  ftsIds.forEach((id, i) => {
    score.set(id, (score.get(id) ?? 0) + 1 / (opts.k + i + 1));
    origen.set(id, "fts");
  });
  semIds.forEach((id, i) => {
    score.set(id, (score.get(id) ?? 0) + opts.pesoSemantica / (opts.k + i + 1));
    origen.set(id, origen.has(id) ? "ambos" : "semantica");
  });

  if (opts.penalizados?.size && (opts.factorPenalizacion ?? 1) !== 1) {
    for (const id of opts.penalizados) {
      const s = score.get(id);
      if (s !== undefined) score.set(id, s * (opts.factorPenalizacion ?? 1));
    }
  }

  if (opts.promovidos?.size) {
    for (const [id, factor] of opts.promovidos) {
      if (factor <= 1) continue;
      const s = score.get(id);
      if (s !== undefined) score.set(id, s * factor);
    }
  }

  const ordenados = [...score.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([id]) => id);

  return { ordenados, origen };
}

/**
 * Conteo honesto de coincidencias cuando el pool FTS pudo quedar truncado.
 * El total navegable (`ordenados.length`) está acotado por el tamaño del pool
 * FTS; este número suma el conteo FTS real (exacto si el pool se truncó) más
 * los hits SOLO semánticos (acotados por su propio pool), de modo que nunca
 * sea menor que el total navegable.
 */
export function totalCoincidencias(ftsCount: number, soloSemantica: number): number {
  return ftsCount + soloSemantica;
}
