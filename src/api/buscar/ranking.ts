/**
 * ranking.ts
 * ──────────────────────────────────────────────────────────
 * Fusión de candidatos para la búsqueda híbrida de artículos.
 * Puro (sin DB ni Express) para poder testearlo en unidad: el
 * handler de /api/buscar/articulos arma las dos listas de ids
 * (FTS y semántica) y delega acá la fusión y el orden final.
 * ──────────────────────────────────────────────────────────
 */

/**
 * Factor que multiplica el score de una norma derogada en las búsquedas
 * CONCEPTUALES (leyes y artículos): las hunde por debajo de las vigentes
 * comparables sin excluirlas ni mandarlas ciegamente al fondo — una
 * derogada muy relevante sigue apareciendo (el chip "Derogada" de la UI
 * avisa). No aplica al modo 'filtros' (búsqueda por número o solo fechas):
 * quien pide una norma concreta la quiere aunque esté derogada.
 */
export const PENALIZACION_DEROGADA = 0.5;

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
   * Ids cuyo score fusionado se multiplica por el factor asociado (artículos
   * de normas derogadas, o leyes modificatorias que enterraban a la norma
   * central): los hunde respecto de los no penalizados sin sacarlos de la
   * lista. Factor 1 = no-op para ese id. Si un id necesita combinar DOS
   * penalizaciones (ej: derogada Y modificatoria), el LLAMADOR tiene que
   * MULTIPLICAR los factores antes de meterlos acá — `fusionarRRF` aplica
   * un único factor por id, no combina nada por su cuenta.
   */
  penalizados?: Map<number, number>;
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

  if (opts.penalizados?.size) {
    for (const [id, factor] of opts.penalizados) {
      if (factor === 1) continue; // no-op
      const s = score.get(id);
      if (s !== undefined) score.set(id, s * factor);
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

/**
 * Boost por feedback de relevancia MODERADO (ver docs/decisiones-busqueda.md):
 * espejo de PENALIZACION_DEROGADA (server.ts) pero en la dirección contraria,
 * y solo para propuestas con estado='aprobada' (aprobadas a mano desde el
 * panel interno, /api/admin/feedback en admin.ts — el voto de un usuario solo
 * crea/engorda una propuesta 'pendiente', nunca boostea por sí solo). Techo
 * logarítmico (FACTOR_BOOST_MAX): una norma con muchísimos votos no puede
 * dominar el ranking por completo, solo subir hasta 1.5x. La escala está
 * calibrada para poco tráfico: cada voto ya pasó la moderación del admin, así
 * que un solo voto aprobado debe mover el ranking de forma visible (×1.24) —
 * el techo se alcanza con ~3 votos.
 */
const FACTOR_BOOST_MAX = 0.5;
const FACTOR_BOOST_ESCALA = 0.35;

export function factorBoost(votos: number): number {
  return 1 + Math.min(FACTOR_BOOST_MAX, Math.log(1 + votos) * FACTOR_BOOST_ESCALA);
}
