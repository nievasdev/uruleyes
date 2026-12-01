/**
 * The canonical id of a law from Parliament's listing (parliament-source-id.ts): the dedup key of
 * the raw rows, `parlamento-ley-<Numero_de_Ley>` (R-104, R-122).
 */
import { describe, it, expect } from "vitest";
import { parliamentSourceId } from "../ingesta/parliament-source-id";

describe("parliamentSourceId", () => {
  it("builds the id from a string law number, as Parliament sends every field", () => {
    expect(parliamentSourceId({ Numero_de_Ley: "20403" })).toBe("parlamento-ley-20403");
  });

  it("accepts a numeric law number", () => {
    expect(parliamentSourceId({ Numero_de_Ley: 19889 })).toBe("parlamento-ley-19889");
  });

  it("trims the spaces around the number", () => {
    expect(parliamentSourceId({ Numero_de_Ley: "  18331 " })).toBe("parlamento-ley-18331");
  });

  it("keeps law 0, a real 1997 pension law", () => {
    expect(parliamentSourceId({ Numero_de_Ley: "0" })).toBe("parlamento-ley-0");
  });

  it.each([
    ["missing", {}],
    ["empty", { Numero_de_Ley: "" }],
    ["blank", { Numero_de_Ley: "   " }],
    ["not a number", { Numero_de_Ley: Number.NaN }],
    ["of another type", { Numero_de_Ley: true }],
  ])("gives no id when the number is %s", (_case, payload) => {
    expect(parliamentSourceId(payload)).toBeNull();
  });
});
