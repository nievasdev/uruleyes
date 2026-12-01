/**
 * Roman numeral conversion (roman-numerals.ts): a leaf module shared by the annex parser
 * (articles numbered "Artículo V") and the query interpreter ("artículo III").
 * Covers R-02 and R-117 of docs/requirements.
 */
import { describe, it, expect } from "vitest";
import { numberToRoman, romanToNumber } from "../comun/roman-numerals";

/** Cases as `{ roman: value }`, turned into `[value, roman]` pairs for `it.each`. */
function cases(table: Record<string, number>): Array<[number, string]> {
  return Object.entries(table).map(([roman, value]) => [value, roman]);
}

const SINGLE_SYMBOLS = cases({ I: 1, V: 5, X: 10, L: 50, C: 100, D: 500, M: 1000 });
const SUBTRACTIVE_FORMS = cases({ IV: 4, IX: 9, XL: 40, XC: 90, CD: 400, CM: 900 });
const COMPOUNDS = cases({
  III: 3, XI: 11, XIII: 13, XIV: 14, XIX: 19, XLII: 42,
  CDXLIV: 444, CMXCIX: 999, MCMXCIV: 1994, MMXXVI: 2026,
});
const LAST_SYMBOL_SMALLEST = cases({ VI: 6, XV: 15, LI: 51 });
const EVERY_CANONICAL_VALUE = [...SINGLE_SYMBOLS, ...SUBTRACTIVE_FORMS, ...COMPOUNDS, ...LAST_SYMBOL_SMALLEST]
  .map(([value]) => value);

describe("romanToNumber", () => {
  it.each(SINGLE_SYMBOLS)("reads %i from the single symbol %s", (value, roman) => {
    expect(romanToNumber(roman)).toBe(value);
  });

  it.each(SUBTRACTIVE_FORMS)("subtracts a smaller symbol before a larger one: %i is %s", (value, roman) => {
    expect(romanToNumber(roman)).toBe(value);
  });

  it.each(COMPOUNDS)("adds compound numerals: %i is %s", (value, roman) => {
    expect(romanToNumber(roman)).toBe(value);
  });

  it.each(LAST_SYMBOL_SMALLEST)("adds the last symbol even when it is the smallest: %i is %s", (value, roman) => {
    expect(romanToNumber(roman)).toBe(value);
  });

  it("reads an empty string as zero", () => {
    expect(romanToNumber("")).toBe(0);
  });
});

describe("numberToRoman", () => {
  it.each(SINGLE_SYMBOLS)("writes %i as the single symbol %s", (value, roman) => {
    expect(numberToRoman(value)).toBe(roman);
  });

  it.each(SUBTRACTIVE_FORMS)("uses the canonical subtractive form: %i is %s", (value, roman) => {
    expect(numberToRoman(value)).toBe(roman);
  });

  it.each(COMPOUNDS)("writes compound numerals: %i is %s", (value, roman) => {
    expect(numberToRoman(value)).toBe(roman);
  });

  it("is the exact inverse of romanToNumber for canonical numerals", () => {
    for (const value of EVERY_CANONICAL_VALUE) {
      expect(romanToNumber(numberToRoman(value))).toBe(value);
    }
  });
});
