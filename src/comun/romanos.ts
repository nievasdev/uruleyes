/**
 * romanos.ts
 * ──────────────────────────────────────────────────────────
 * Conversión número↔romano. Módulo hoja (sin imports propios) para que tanto
 * `normalizar-core.ts` (parser de anexos, artículos numerados en romanos)
 * como `busqueda.ts` (buscador: citar "artículo III") puedan usarlo sin
 * arrastrarse cheerio/db entre sí — ver el comentario de pureza en
 * `normalizar-core.ts` y `src/__tests__/pureza-unit.test.ts`.
 * ──────────────────────────────────────────────────────────
 */

const VALORES_ROMANOS: Record<string, number> = { I: 1, V: 5, X: 10, L: 50, C: 100, D: 500, M: 1000 };

/**
 * Convierte un numeral romano ("I", "XLII", "MCMXCIV") a su valor entero,
 * regla sustractiva incluida (IV=4, IX=9, XL=40, XC=90, CD=400, CM=900):
 * si un símbolo vale menos que el que le sigue, se resta en vez de sumar.
 * No valida que `romano` sea un romano bien formado (ver `numeroARomano`
 * para la conversión inversa, que sí sirve como validador canónico).
 */
export function romanoANumero(romano: string): number {
  let total = 0;
  for (let i = 0; i < romano.length; i++) {
    const actual = VALORES_ROMANOS[romano[i]];
    const siguiente = i + 1 < romano.length ? VALORES_ROMANOS[romano[i + 1]] : 0;
    total += actual < siguiente ? -actual : actual;
  }
  return total;
}

// Tabla de símbolos en orden descendente (incluye las formas sustractivas)
// para la conversión número->romano por el algoritmo greedy estándar.
const SIMBOLOS: Array<[valor: number, simbolo: string]> = [
  [1000, "M"], [900, "CM"], [500, "D"], [400, "CD"],
  [100, "C"], [90, "XC"], [50, "L"], [40, "XL"],
  [10, "X"], [9, "IX"], [5, "V"], [4, "IV"], [1, "I"],
];

/**
 * Convierte un entero positivo a su representación romana CANÓNICA (la
 * forma sustractiva estándar: IV nunca IIII, XL nunca XXXX). Usada como
 * validador: `busqueda.ts` la usa para descartar palabras que por
 * casualidad están hechas solo de letras romanas ("MIL", "VIL", "ID") pero
 * no son un numeral real — ver `esNumeroRomanoValido` ahí.
 */
export function numeroARomano(n: number): string {
  let resto = n;
  let resultado = "";
  for (const [valor, simbolo] of SIMBOLOS) {
    while (resto >= valor) {
      resultado += simbolo;
      resto -= valor;
    }
  }
  return resultado;
}
