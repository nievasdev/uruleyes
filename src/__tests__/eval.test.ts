/**
 * Tests de evaluarGolden (eval/evaluar.ts) con una `buscar` FALSA — sin
 * DB, sin HTTP.
 */
import { describe, it, expect } from "vitest";
import { evaluarGolden, type BuscarFn } from "../eval/evaluar.js";
import { GOLDEN, type GoldenEntry } from "../eval/golden.js";

const fakeBuscar = (mapa: Record<string, string[]>): BuscarFn => async (q) => mapa[q] ?? [];

const GOLDEN_PRUEBA: GoldenEntry[] = [
  { q: "a", esperado: "ley-1" },
  { q: "b", esperado: "ley-2" },
  { q: "c", esperado: "ley-3" },
];

describe("evaluarGolden", () => {
  it("cuenta el puesto 1-based correctamente", async () => {
    const buscar = fakeBuscar({ a: ["ley-1", "ley-x"] });
    const resumen = await evaluarGolden([{ q: "a", esperado: "ley-1" }], buscar);
    expect(resumen.resultados[0].puesto).toBe(1);
    expect(resumen.resultados[0].enTopK).toBe(true);
  });

  it("puesto null cuando el esperado no aparece", async () => {
    const buscar = fakeBuscar({ a: ["ley-x", "ley-y"] });
    const resumen = await evaluarGolden([{ q: "a", esperado: "ley-1" }], buscar);
    expect(resumen.resultados[0].puesto).toBeNull();
    expect(resumen.resultados[0].enTopK).toBe(false);
  });

  it("enTopK respeta topK", async () => {
    const ids = ["ley-x1", "ley-x2", "ley-x3", "ley-x4", "ley-x5", "ley-1"];
    const buscar = fakeBuscar({ a: ids });

    const conTop5 = await evaluarGolden([{ q: "a", esperado: "ley-1" }], buscar, 5);
    expect(conTop5.resultados[0].puesto).toBe(6);
    expect(conTop5.resultados[0].enTopK).toBe(false);

    const conTop10 = await evaluarGolden([{ q: "a", esperado: "ley-1" }], buscar, 10);
    expect(conTop10.resultados[0].puesto).toBe(6);
    expect(conTop10.resultados[0].enTopK).toBe(true);
  });

  it("precisionTopK = enTopK/total", async () => {
    const buscar = fakeBuscar({
      a: ["ley-1"],
      b: ["ley-2"],
      c: ["ley-x"],
    });
    const resumen = await evaluarGolden(GOLDEN_PRUEBA, buscar);
    expect(resumen.enTopK).toBe(2);
    expect(resumen.total).toBe(3);
    expect(resumen.precisionTopK).toBeCloseTo(2 / 3);
  });

  it("total refleja la cantidad de entradas del golden", async () => {
    const buscar = fakeBuscar({});
    const resumen = await evaluarGolden(GOLDEN_PRUEBA, buscar);
    expect(resumen.total).toBe(GOLDEN_PRUEBA.length);
  });

  it("golden vacío: precisionTopK 0, sin división por cero", async () => {
    const buscar = fakeBuscar({});
    const resumen = await evaluarGolden([], buscar);
    expect(resumen.total).toBe(0);
    expect(resumen.enTopK).toBe(0);
    expect(resumen.precisionTopK).toBe(0);
    expect(resumen.resultados).toEqual([]);
  });
});

describe("GOLDEN (lista semilla)", () => {
  it("no está vacía", () => {
    expect(GOLDEN.length).toBeGreaterThan(0);
  });

  it("cada `esperado` es un fuente_id válido (ley, decreto o código)", () => {
    for (const g of GOLDEN) {
      expect(g.esperado).toMatch(/^(parlamento-ley-\d+|impo-decreto-\d+-\d+|impo-codigo-[a-z0-9-]+)$/);
    }
  });

  it("no hay queries `q` duplicadas", () => {
    const qs = GOLDEN.map((g) => g.q);
    expect(new Set(qs).size).toBe(qs.length);
  });

  it("ninguna `q` está vacía", () => {
    for (const g of GOLDEN) {
      expect(g.q.trim().length).toBeGreaterThan(0);
    }
  });
});
