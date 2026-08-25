/**
 * Tests de USER_AGENT (utils.ts) — valor puro, sin DB.
 */
import { describe, it, expect } from "vitest";
import { USER_AGENT } from "../comun/utils";

describe("USER_AGENT", () => {
  it('no contiene el token "bot" (el WAF de parlamento.gub.uy corta el stream HTTP/2 para cualquier User-Agent que lo tenga)', () => {
    expect(USER_AGENT).not.toMatch(/bot/i);
  });

  it("incluye uruleyes.uy para no degradar a un User-Agent anónimo", () => {
    expect(USER_AGENT).toContain("uruleyes.uy");
  });
});
