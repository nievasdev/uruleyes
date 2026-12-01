/**
 * Roman numeral conversion, both ways. A leaf module with no imports, so the annex parser
 * (articles numbered "Artículo V") and the query interpreter ("artículo III") can share it
 * without pulling in each other's dependencies.
 */

const SYMBOL_VALUES: Readonly<Record<string, number>> = {
  I: 1, V: 5, X: 10, L: 50, C: 100, D: 500, M: 1000,
};

/** Symbols from largest to smallest, subtractive forms included, for the greedy conversion. */
const CANONICAL_SYMBOL_VALUES: Readonly<Record<string, number>> = {
  M: 1000, CM: 900, D: 500, CD: 400,
  C: 100, XC: 90, L: 50, XL: 40,
  X: 10, IX: 9, V: 5, IV: 4, I: 1,
};

/**
 * The value of a roman numeral ("XLII" → 42), with the subtractive rule: a symbol smaller than
 * the next one is subtracted. It does not check that the numeral is well formed (compare with
 * `numberToRoman` for that), and a letter that is not a roman symbol gives `NaN`.
 */
export function romanToNumber(roman: string): number {
  let total = 0;
  for (let i = 0; i < roman.length; i++) {
    const value = SYMBOL_VALUES[roman[i]];
    const nextValue = SYMBOL_VALUES[roman[i + 1]] ?? 0;
    total += value < nextValue ? -value : value;
  }
  return total;
}

/**
 * The canonical roman numeral of a positive integer (IV, never IIII). Used as a validator:
 * a word made only of roman letters ("MIL", "VIL") is a numeral only if it round-trips.
 */
export function numberToRoman(value: number): string {
  let remaining = value;
  let roman = "";
  for (const [symbol, symbolValue] of Object.entries(CANONICAL_SYMBOL_VALUES)) {
    while (remaining >= symbolValue) {
      roman += symbol;
      remaining -= symbolValue;
    }
  }
  return roman;
}
