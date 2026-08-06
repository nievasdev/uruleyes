/**
 * sql-where.ts
 * ──────────────────────────────────────────────────────────
 * Helper interno PURO (sin pg, sin Express) para acumular condiciones WHERE
 * numerando sus placeholders ($1, $2...) de forma segura, en vez de escribir
 * `$${params.length}` a mano cada vez — patrón que hoy se repite igual en
 * admin.ts (`construirFiltros`) y en articulos-matching.ts/leyes-matching.ts
 * (`construirFiltrosArticulos`/`construirFiltrosLeyes`).
 *
 * Etapa 1 del refactor (ver PLAN-REFACTOR-BACKEND.md): SOLO se crea acá.
 * TODAVÍA NO se adoptó en ningún call site — esos tres archivos siguen con
 * su `params.push(valor); where.push(\`col = $${params.length}\`)` de
 * siempre. Migrarlos a este helper es una etapa posterior, para no mezclar
 * "mudanza sin cambios de comportamiento" con "reescribir queries".
 * ──────────────────────────────────────────────────────────
 */

export interface CondicionesWhere {
  /** Fragmentos ya armados con sus placeholders numerados, listos para `.join(" AND ")`. */
  where: string[];
  /** Valores en el mismo orden que sus placeholders ($1, $2...). */
  params: unknown[];
}

/**
 * Acumulador de condiciones WHERE con numeración automática de placeholders.
 * `paramsIniciales` permite arrancar con params ya puestos (ej. si la query
 * ya usa un $1 fijo antes de los filtros dinámicos) — la numeración de los
 * nuevos placeholders sigue desde ahí.
 */
export function crearAcumuladorWhere(paramsIniciales: unknown[] = []) {
  const where: string[] = [];
  const params: unknown[] = [...paramsIniciales];

  return {
    /**
     * Agrega una condición con un único valor. `condicion` recibe el
     * placeholder ya numerado (ej. "$3") y devuelve el fragmento SQL
     * completo — permite condiciones como `col = $3`, `col >= $3::date`, o
     * reusar el mismo placeholder más de una vez dentro del fragmento
     * (`a ILIKE $3 OR b ILIKE $3`).
     */
    agregar(condicion: (placeholder: string) => string, valor: unknown): void {
      params.push(valor);
      where.push(condicion(`$${params.length}`));
    },

    /** Agrega una condición fija, sin parámetro (ej. `total = 0`). */
    agregarLiteral(condicion: string): void {
      where.push(condicion);
    },

    /** Devuelve las condiciones acumuladas y los params en el mismo orden que sus placeholders. */
    emitir(): CondicionesWhere {
      return { where, params };
    },
  };
}
