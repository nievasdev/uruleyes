/**
 * Tests del acumulador de condiciones WHERE (sql-where.ts). Puro: no toca
 * DB ni Express, solo la numeración de placeholders y el orden de params.
 */
import { describe, it, expect } from "vitest";
import { crearAcumuladorWhere } from "../comun/sql-where";

describe("crearAcumuladorWhere", () => {
  it("sin condiciones: where y params vacíos", () => {
    const acc = crearAcumuladorWhere();
    expect(acc.emitir()).toEqual({ where: [], params: [] });
  });

  it("una condición: numera $1 y guarda el valor", () => {
    const acc = crearAcumuladorWhere();
    acc.agregar(p => `endpoint = ${p}`, "leyes");
    expect(acc.emitir()).toEqual({ where: ["endpoint = $1"], params: ["leyes"] });
  });

  it("varias condiciones: numeración correlativa $1, $2, $3", () => {
    const acc = crearAcumuladorWhere();
    acc.agregar(p => `endpoint = ${p}`, "leyes");
    acc.agregar(p => `modo = ${p}`, "and");
    acc.agregar(p => `ip_hash = ${p}`, "abc123");
    expect(acc.emitir()).toEqual({
      where: ["endpoint = $1", "modo = $2", "ip_hash = $3"],
      params: ["leyes", "and", "abc123"],
    });
  });

  it("los params salen en el mismo orden que sus placeholders", () => {
    const acc = crearAcumuladorWhere();
    acc.agregar(p => `a >= ${p}`, "2020-01-01");
    acc.agregar(p => `a <= ${p}`, "2020-12-31");
    const { where, params } = acc.emitir();
    expect(where).toEqual(["a >= $1", "a <= $2"]);
    expect(params).toEqual(["2020-01-01", "2020-12-31"]);
  });

  it("reusa el mismo placeholder dos veces dentro de una condición (ILIKE OR)", () => {
    const acc = crearAcumuladorWhere();
    acc.agregar(p => `(q ILIKE ${p} OR q_normalizada ILIKE ${p})`, "%despido%");
    expect(acc.emitir()).toEqual({
      where: ["(q ILIKE $1 OR q_normalizada ILIKE $1)"],
      params: ["%despido%"],
    });
  });

  it("agregarLiteral no consume ni agrega params", () => {
    const acc = crearAcumuladorWhere();
    acc.agregar(p => `endpoint = ${p}`, "leyes");
    acc.agregarLiteral("total = 0");
    expect(acc.emitir()).toEqual({
      where: ["endpoint = $1", "total = 0"],
      params: ["leyes"],
    });
  });

  it("paramsIniciales no vacío: la numeración sigue desde ahí", () => {
    const acc = crearAcumuladorWhere(["primero"]);
    acc.agregar(p => `col = ${p}`, "segundo");
    expect(acc.emitir()).toEqual({
      where: ["col = $2"],
      params: ["primero", "segundo"],
    });
  });
});
