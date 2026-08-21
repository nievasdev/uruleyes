/**
 * Tests UNITARIOS puros de construirFiltrosLeyes (leyes-matching.ts): no
 * toca DB ni HTTP, solo arma el array de cláusulas WHERE + empuja valores a
 * `params`. Espejo en unidad NORMA de los tests de construirFiltrosArticulos
 * (no existen todavía como archivo propio; este es el primero de la familia
 * *-matching.test.ts).
 */
import { describe, it, expect } from "vitest";
import { construirFiltrosLeyes } from "../api/buscar/matching-leyes";
import type { QueryInterpretada } from "../api/buscar/interpretar";

/**
 * QueryInterpretada "vacía": todos los campos en su valor neutro, para que
 * cada test solo tenga que overridear lo que le importa y quede legible.
 */
function interp(overrides: Partial<QueryInterpretada> = {}): QueryInterpretada {
  return {
    textoConceptual: "",
    tsquery: null,
    tsqueryOr: null,
    usarWebsearch: false,
    numeroLey: null,
    numeroArticulo: null,
    numeroDecreto: null,
    anioDecreto: null,
    soloConstitucion: false,
    fechaDesde: null,
    fechaHasta: null,
    sinonimosAplicados: {},
    correcciones: {},
    sugerencia: null,
    fuenteIdPromovido: null,
    soloAlias: false,
    ...overrides,
  };
}

describe("construirFiltrosLeyes", () => {
  it("sin identificador ni fechas: un tipo del cliente agrega el filtro tipo_norma", () => {
    const params: unknown[] = [];
    const where = construirFiltrosLeyes(interp(), "decreto", params);
    expect(where).toEqual([`l.tipo_norma = $1`]);
    expect(params).toEqual(["decreto"]);
  });

  it("sin tipo ni identificador ni fechas: no agrega ningún filtro", () => {
    const params: unknown[] = [];
    const where = construirFiltrosLeyes(interp(), undefined, params);
    expect(where).toEqual([]);
    expect(params).toEqual([]);
  });

  it("precedencia: numeroLey presente ignora un `tipo` contradictorio del cliente ('decreto')", () => {
    // Si no se ignorara, se armaría un WHERE imposible (numero_ley = X AND
    // tipo_norma = 'ley' AND tipo_norma = 'decreto', que nunca matchea nada).
    const params: unknown[] = [];
    const where = construirFiltrosLeyes(interp({ numeroLey: 19889 }), "decreto", params);
    expect(where).toEqual([`l.numero_ley = $1 AND l.tipo_norma = 'ley'`]);
    expect(params).toEqual([19889]);
  });

  it("precedencia: numeroDecreto presente ignora un `tipo` contradictorio del cliente ('ley')", () => {
    const params: unknown[] = [];
    const where = construirFiltrosLeyes(interp({ numeroDecreto: 242 }), "ley", params);
    expect(where).toEqual([`l.numero_ley = $1 AND l.tipo_norma = 'decreto'`]);
    expect(params).toEqual([242]);
  });

  it("precedencia: soloConstitucion presente ignora un `tipo` contradictorio del cliente ('ley')", () => {
    const params: unknown[] = [];
    const where = construirFiltrosLeyes(interp({ soloConstitucion: true }), "ley", params);
    expect(where).toEqual([`l.tipo_norma = 'constitucion'`]);
    expect(params).toEqual([]);
  });

  it("numeroLey agrega numero_ley Y fuerza tipo_norma='ley' (los decretos reinician numeración por año)", () => {
    const params: unknown[] = [];
    const where = construirFiltrosLeyes(interp({ numeroLey: 19889 }), undefined, params);
    expect(where).toEqual([`l.numero_ley = $1 AND l.tipo_norma = 'ley'`]);
    expect(params).toEqual([19889]);
  });

  it("numeroDecreto fuerza tipo_norma='decreto', sin anioDecreto no agrega filtro de año", () => {
    const params: unknown[] = [];
    const where = construirFiltrosLeyes(interp({ numeroDecreto: 242 }), undefined, params);
    expect(where).toEqual([`l.numero_ley = $1 AND l.tipo_norma = 'decreto'`]);
    expect(params).toEqual([242]);
  });

  it("numeroDecreto + anioDecreto agrega también el filtro de anio_norma", () => {
    const params: unknown[] = [];
    const where = construirFiltrosLeyes(interp({ numeroDecreto: 242, anioDecreto: 2019 }), undefined, params);
    expect(where).toEqual([
      `l.numero_ley = $1 AND l.tipo_norma = 'decreto'`,
      `l.anio_norma = $2`,
    ]);
    expect(params).toEqual([242, 2019]);
  });

  it("numeroArticulo se expresa como EXISTS sobre leyes_articulos (unidad NORMA), no como filtro de artículo", () => {
    const params: unknown[] = [];
    const where = construirFiltrosLeyes(interp({ numeroArticulo: "26" }), undefined, params);
    expect(where).toEqual([
      `EXISTS (SELECT 1 FROM leyes_articulos a WHERE a.fuente_id = l.fuente_id AND (a.numero = $1 OR a.numero LIKE $1 || ' (Anexo%'))`,
    ]);
    // numeroArticulo es string en QueryInterpretada (dígitos o romano
    // validado) — el filtro pushea ese string tal cual.
    expect(params).toEqual(["26"]);
  });

  it("fechaDesde/fechaHasta agregan los filtros de fecha_promulgacion", () => {
    const params: unknown[] = [];
    const where = construirFiltrosLeyes(
      interp({ fechaDesde: "2020-01-01", fechaHasta: "2021-12-31" }),
      undefined,
      params,
    );
    expect(where).toEqual([
      `l.fecha_promulgacion >= $1`,
      `l.fecha_promulgacion <= $2`,
    ]);
    expect(params).toEqual(["2020-01-01", "2021-12-31"]);
  });

  it("opts.tipoOverride fuerza el tipo ignorando el `tipo` del cliente (ni siquiera evalúa precedencia por identificador)", () => {
    const params: unknown[] = [];
    // Incluso con un numeroLey presente (que normalmente ignoraría `tipo`),
    // tipoOverride toma otra rama del if/else y gana igual.
    const where = construirFiltrosLeyes(interp({ numeroLey: 19889 }), "decreto", params, {
      tipoOverride: "constitucion",
    });
    expect(where[0]).toBe(`l.tipo_norma = $1`);
    expect(params[0]).toBe("constitucion");
  });

  it("opts.incluirTipo=false omite el filtro de tipo aunque el cliente pase `tipo`", () => {
    const params: unknown[] = [];
    const where = construirFiltrosLeyes(interp(), "ley", params, { incluirTipo: false });
    expect(where).toEqual([]);
    expect(params).toEqual([]);
  });

  it("placeholders correlativos: el índice de cada $N coincide con la posición real en params, aun combinando varios filtros", () => {
    const params: unknown[] = [];
    const where = construirFiltrosLeyes(
      interp({
        numeroDecreto: 242,
        anioDecreto: 2019,
        fechaDesde: "2018-01-01",
        fechaHasta: "2020-01-01",
      }),
      undefined,
      params,
    );
    // numero_ley/tipo_norma → $1, anio_norma → $2, fecha_desde → $3, fecha_hasta → $4.
    expect(where).toEqual([
      `l.numero_ley = $1 AND l.tipo_norma = 'decreto'`,
      `l.anio_norma = $2`,
      `l.fecha_promulgacion >= $3`,
      `l.fecha_promulgacion <= $4`,
    ]);
    expect(params).toEqual([242, 2019, "2018-01-01", "2020-01-01"]);
    // Cada placeholder referenciado en el WHERE debe apuntar exactamente a
    // la posición de params que lleva el valor esperado (1-indexado).
    expect(params[0]).toBe(242);
    expect(params[1]).toBe(2019);
    expect(params[2]).toBe("2018-01-01");
    expect(params[3]).toBe("2020-01-01");
  });

  it("placeholders correlativos con un `params` no vacío al entrar (simula reuso junto al texto de la tsquery)", () => {
    // idsLeyesFts/idsLeyesSemantica arrancan `params` con [texto]/[vector]
    // antes de llamar a construirFiltrosLeyes — el primer filtro debe
    // arrancar en $2, no en $1.
    const params: unknown[] = ["texto de la tsquery"];
    const where = construirFiltrosLeyes(interp({ numeroLey: 19889 }), undefined, params);
    expect(where).toEqual([`l.numero_ley = $2 AND l.tipo_norma = 'ley'`]);
    expect(params).toEqual(["texto de la tsquery", 19889]);
  });
});
