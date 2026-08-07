/**
 * Tests del núcleo puro de /api/buscar/articulos (buscar-articulos-core.ts):
 * armado de penalizados, mapeo de promovidos (feedback + alias) y el SQL
 * de detalle. Puro: no toca DB ni HTTP.
 */
import { describe, it, expect } from "vitest";
import { armarPenalizadosArticulos, mapearPromovidosArticulos, sqlDetallesArticulos } from "../api/buscar/articulos-core";

describe("armarPenalizadosArticulos", () => {
  it("cada id del set entra con el factor de penalización", () => {
    const p = armarPenalizadosArticulos(new Set([1, 2, 3]), 0.5);
    expect(p.get(1)).toBe(0.5);
    expect(p.get(2)).toBe(0.5);
    expect(p.get(3)).toBe(0.5);
    expect(p.size).toBe(3);
  });

  it("set vacío da Map vacío", () => {
    const p = armarPenalizadosArticulos(new Set(), 0.5);
    expect(p.size).toBe(0);
  });
});

describe("mapearPromovidosArticulos", () => {
  it("factor de feedback solo, sin alias", () => {
    const filas = [{ id: 10, fuente_id: "parlamento-ley-19889" }];
    const factoresPorFuente = new Map([["parlamento-ley-19889", 1.24]]);
    const p = mapearPromovidosArticulos(filas, factoresPorFuente, null, 3);
    expect(p.get(10)).toBe(1.24);
  });

  it("alias sin feedback: factor es el boost fijo de alias", () => {
    const filas = [{ id: 20, fuente_id: "impo-codigo-civil" }];
    const p = mapearPromovidosArticulos(filas, new Map(), "impo-codigo-civil", 3);
    expect(p.get(20)).toBe(3);
  });

  it("alias Y feedback en la misma fuente: gana el MÁXIMO, nunca la suma", () => {
    const filas = [{ id: 30, fuente_id: "impo-codigo-civil" }];
    const factoresPorFuente = new Map([["impo-codigo-civil", 1.5]]);
    // boost de alias (3) > feedback (1.5) -> gana el alias
    const p = mapearPromovidosArticulos(filas, factoresPorFuente, "impo-codigo-civil", 3);
    expect(p.get(30)).toBe(3);
  });

  it("alias con feedback más alto que el boost fijo: gana el feedback", () => {
    const filas = [{ id: 31, fuente_id: "impo-codigo-civil" }];
    const factoresPorFuente = new Map([["impo-codigo-civil", 5]]);
    const p = mapearPromovidosArticulos(filas, factoresPorFuente, "impo-codigo-civil", 3);
    expect(p.get(31)).toBe(5);
  });

  it("ni feedback ni alias: no entra al Map", () => {
    const filas = [{ id: 40, fuente_id: "parlamento-ley-1" }];
    const p = mapearPromovidosArticulos(filas, new Map(), null, 3);
    expect(p.has(40)).toBe(false);
  });

  it("varias filas: cada una se resuelve independientemente", () => {
    const filas = [
      { id: 1, fuente_id: "a" },
      { id: 2, fuente_id: "b" },
      { id: 3, fuente_id: "c" },
    ];
    const factoresPorFuente = new Map([["a", 1.3]]);
    const p = mapearPromovidosArticulos(filas, factoresPorFuente, "b", 3);
    expect(p.get(1)).toBe(1.3);
    expect(p.get(2)).toBe(3);
    expect(p.has(3)).toBe(false);
  });
});

describe("sqlDetallesArticulos", () => {
  it("sin textoTsquery: un solo param (el array de ids), rank NULL", () => {
    const { sql, params } = sqlDetallesArticulos({ ids: [1, 2], textoTsquery: null, fn: null });
    expect(params).toEqual([[1, 2]]);
    expect(sql).toContain("NULL::float AS rank");
    expect(sql).not.toContain("ts_rank");
  });

  it("con textoTsquery+fn: numeración de placeholders correlativa $1, $2", () => {
    const { sql, params } = sqlDetallesArticulos({
      ids: [5, 6, 7],
      textoTsquery: "despido",
      fn: "websearch_to_tsquery",
    });
    expect(params).toEqual([[5, 6, 7], "despido"]);
    expect(sql).toContain("$1::int[]");
    expect(sql).toContain("websearch_to_tsquery('spanish_unaccent', $2)");
    expect(sql).toContain("ts_rank");
    expect(sql).toContain("ts_headline");
  });

  it("textoTsquery sin fn: no arma la rama de ranking (falta uno de los dos)", () => {
    const { sql, params } = sqlDetallesArticulos({ ids: [1], textoTsquery: "algo", fn: null });
    expect(params).toEqual([[1]]);
    expect(sql).toContain("NULL::float AS rank");
  });
});
