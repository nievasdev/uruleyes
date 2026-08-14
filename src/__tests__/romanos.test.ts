/**
 * Tests de romanos.ts — conversión número↔romano, módulo hoja compartido
 * por normalizar-core.ts (parser de anexos) y busqueda.ts (citar "artículo
 * III"). romanoANumero ya tiene su cobertura histórica en normalizar.test.ts
 * (re-exportada desde normalizar-core.ts); acá se cubre numeroARomano, la
 * conversión inversa nueva.
 */
import { describe, it, expect } from "vitest";
import { numeroARomano, romanoANumero } from "../comun/romanos";

describe("numeroARomano", () => {
  it("símbolos simples", () => {
    expect(numeroARomano(1)).toBe("I");
    expect(numeroARomano(5)).toBe("V");
    expect(numeroARomano(10)).toBe("X");
    expect(numeroARomano(50)).toBe("L");
    expect(numeroARomano(100)).toBe("C");
    expect(numeroARomano(500)).toBe("D");
    expect(numeroARomano(1000)).toBe("M");
  });

  it("formas sustractivas (nunca repite 4 veces un símbolo)", () => {
    expect(numeroARomano(4)).toBe("IV");
    expect(numeroARomano(9)).toBe("IX");
    expect(numeroARomano(40)).toBe("XL");
    expect(numeroARomano(90)).toBe("XC");
    expect(numeroARomano(400)).toBe("CD");
    expect(numeroARomano(900)).toBe("CM");
  });

  it("compuestos", () => {
    expect(numeroARomano(3)).toBe("III");
    expect(numeroARomano(11)).toBe("XI");
    expect(numeroARomano(13)).toBe("XIII");
    expect(numeroARomano(42)).toBe("XLII");
    expect(numeroARomano(1994)).toBe("MCMXCIV");
  });

  it("es la inversa exacta de romanoANumero para los canónicos (ida y vuelta)", () => {
    for (const n of [1, 3, 4, 9, 11, 14, 19, 40, 90, 444, 999, 1994, 2026]) {
      expect(romanoANumero(numeroARomano(n))).toBe(n);
    }
  });
});
