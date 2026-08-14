/**
 * Tests del núcleo puro de /api/buscar/leyes (buscar-leyes-core.ts):
 * armado de penalizaciones, las dos promociones (título/alias) y la
 * tubería completa de ranking. Puro: no toca DB ni HTTP.
 */
import { describe, it, expect } from "vitest";
import {
  armarPenalizadosLeyes,
  aplicarPromocionTitulo,
  aplicarPromocionAlias,
  filtrarPromoviblesTitulo,
  sqlDetallesLeyes,
  rankearLeyes,
  normalizarQueryParaTitulo,
  type DatosCandidatoLey,
} from "../api/buscar/leyes-core";

const OPTS_PENALIZACION = { penalizacionDerogada: 0.5, penalizacionModificatoria: 0.8 };

describe("armarPenalizadosLeyes", () => {
  it("derogada sola: entra con el factor de derogación", () => {
    const datos: DatosCandidatoLey[] = [{ id: 1, titulo: "LEY DE ALQUILERES", vigencia: "derogada" }];
    const p = armarPenalizadosLeyes(datos, OPTS_PENALIZACION);
    expect(p.get(1)).toBe(0.5);
  });

  it("modificatoria sola: entra con el factor de modificatoria", () => {
    const datos: DatosCandidatoLey[] = [
      { id: 2, titulo: "MODIFICACIONES DE LA LEY 19.210", vigencia: "vigente" },
    ];
    const p = armarPenalizadosLeyes(datos, OPTS_PENALIZACION);
    expect(p.get(2)).toBe(0.8);
  });

  it("las dos juntas: los factores se MULTIPLICAN", () => {
    const datos: DatosCandidatoLey[] = [
      { id: 3, titulo: "MODIFICACIONES DE LA LEY 19.210", vigencia: "derogada" },
    ];
    const p = armarPenalizadosLeyes(datos, OPTS_PENALIZACION);
    expect(p.get(3)).toBeCloseTo(0.5 * 0.8);
  });

  it("ninguna: no entra al Map (factor 1, no-op)", () => {
    const datos: DatosCandidatoLey[] = [{ id: 4, titulo: "LEY DE INCLUSION FINANCIERA", vigencia: "vigente" }];
    const p = armarPenalizadosLeyes(datos, OPTS_PENALIZACION);
    expect(p.has(4)).toBe(false);
  });
});

describe("aplicarPromocionTitulo", () => {
  const tituloPorId = new Map<number, string>([
    [1, "INCLUSION FINANCIERA"],
    [2, "MODIFICACIONES DE LA LEY 19.210. INCLUSION FINANCIERA"],
    [3, "OTRA NORMA CUALQUIERA"],
  ]);

  it("promueve el match preservando el orden RRF del resto", () => {
    const fusionados = [3, 2, 1]; // 1 es el match de título completo
    const r = aplicarPromocionTitulo(fusionados, tituloPorId, "inclusion financiera");
    expect(r).toEqual([1, 3, 2]); // 1 al frente, resto en su orden RRF original
  });

  it("no inserta ids que no estaban en fusionados", () => {
    const fusionados = [3, 2]; // el id 1 (match perfecto) no está presente
    const r = aplicarPromocionTitulo(fusionados, tituloPorId, "inclusion financiera");
    expect(r.sort()).toEqual([2, 3]);
    expect(r).not.toContain(1);
  });

  it("con query vacía no toca nada", () => {
    const fusionados = [3, 2, 1];
    const r = aplicarPromocionTitulo(fusionados, tituloPorId, "");
    expect(r).toEqual(fusionados);
  });

  it("una MODIFICATORIA nunca se promueve aunque el título coincida", () => {
    // esModificatoria excluye el match aunque el resto del título calce.
    const soloModificatoria = new Map<number, string>([[5, "MODIFICACION DE LA LEY 19.210"]]);
    const r = aplicarPromocionTitulo([5], soloModificatoria, "modificacion de la ley 19210");
    expect(r).toEqual([5]); // sin cambios: no hay nada que promover por encima
  });
});

describe("filtrarPromoviblesTitulo", () => {
  const tituloPorId = new Map<number, string | null>([
    [1, "INCLUSION FINANCIERA"],
    [2, "OTRA NORMA CUALQUIERA"],
  ]);

  it("devuelve el id cuyo título completo coincide con la query normalizada", () => {
    const r = filtrarPromoviblesTitulo([1, 2], tituloPorId, "inclusion financiera");
    expect(r).toEqual([1]);
  });

  it("un título que NO coincide no entra", () => {
    const r = filtrarPromoviblesTitulo([2], tituloPorId, "inclusion financiera");
    expect(r).toEqual([]);
  });

  it("un título NULL no rompe y no entra", () => {
    // `leyes.titulo` admite NULL en la DB real; antes de este chequeo
    // `titulo.toLowerCase()` sobre null tiraba un 500 (ver JSDoc de
    // DatosCandidatoLey.titulo).
    const conNulo = new Map<number, string | null>([[1, null]]);
    const r = filtrarPromoviblesTitulo([1], conNulo, "lo que sea");
    expect(r).toEqual([]);
  });

  it("un id que NO está en el Map no entra (y no rompe)", () => {
    const r = filtrarPromoviblesTitulo([99], tituloPorId, "inclusion financiera");
    expect(r).toEqual([]);
  });

  it("con queryNormalizada vacía devuelve []", () => {
    const r = filtrarPromoviblesTitulo([1, 2], tituloPorId, "");
    expect(r).toEqual([]);
  });
});

describe("sqlDetallesLeyes", () => {
  const BASE = {
    ids: [1, 2, 3],
    headlineMaxChars: 8000,
    idsPromoviblesTitulo: [] as number[],
    penalizacionDerogada: 0.5,
  };

  it("SIN texto: no hay LATERAL, el articulo sale NULL::text y params trae solo los ids", () => {
    const { sql, params } = sqlDetallesLeyes({ ...BASE, textoTsquery: null, fn: null });
    expect(sql).not.toContain("LATERAL");
    expect(sql).toContain("NULL::text AS articulo");
    expect(params).toEqual([[1, 2, 3]]);
  });

  it("CON texto: hay LEFT JOIN LATERAL, articulo sale de art.numero y params trae ids/tsquery/promovibles", () => {
    const { sql, params } = sqlDetallesLeyes({
      ...BASE,
      textoTsquery: "despido",
      fn: "websearch_to_tsquery",
      idsPromoviblesTitulo: [7, 8],
    });
    expect(sql).toContain("LEFT JOIN LATERAL");
    expect(sql).toContain("art.numero AS articulo");
    expect(params).toEqual([[1, 2, 3], "despido", [7, 8]]);
  });

  it("CON texto: el número de parámetro de la exclusión por título se calcula, no se hardcodea", () => {
    const { sql } = sqlDetallesLeyes({
      ...BASE,
      textoTsquery: "despido",
      fn: "websearch_to_tsquery",
      idsPromoviblesTitulo: [7, 8],
    });
    expect(sql).toContain("l.id <> ALL($3::int[])");
  });

  it("CON texto: la penalización por derogación se interpola en el CASE del LATERAL", () => {
    const { sql } = sqlDetallesLeyes({
      ...BASE,
      textoTsquery: "despido",
      fn: "websearch_to_tsquery",
      penalizacionDerogada: 0.42, // valor distintivo, no coincide con ningún otro default
    });
    expect(sql).toContain("CASE WHEN a.derogado_por IS NOT NULL THEN 0.42 ELSE 1 END");
  });
});

describe("aplicarPromocionAlias", () => {
  it("inserta cuando no estaba (insertado: true)", () => {
    const { ordenados, insertado } = aplicarPromocionAlias([1, 2, 3], 99);
    expect(ordenados).toEqual([99, 1, 2, 3]);
    expect(insertado).toBe(true);
  });

  it("mueve al frente sin duplicar cuando ya estaba (insertado: false)", () => {
    const { ordenados, insertado } = aplicarPromocionAlias([1, 2, 3], 2);
    expect(ordenados).toEqual([2, 1, 3]);
    expect(insertado).toBe(false);
    expect(ordenados.filter(id => id === 2)).toHaveLength(1);
  });

  it("con null no hace nada", () => {
    const { ordenados, insertado } = aplicarPromocionAlias([1, 2, 3], null);
    expect(ordenados).toEqual([1, 2, 3]);
    expect(insertado).toBe(false);
  });
});

describe("normalizarQueryParaTitulo", () => {
  it("minúsculas, sin tildes, sin puntuación, espacios colapsados", () => {
    expect(normalizarQueryParaTitulo('  Ley de Inclusión, Financiera!  ')).toBe("ley de inclusion financiera");
  });
});

describe("rankearLeyes", () => {
  const OPCIONES = {
    rrfK: 60,
    pesoSemantica: 0.5,
    penalizacionDerogada: 0.5,
    penalizacionModificatoria: 1.0,
    promoverTituloExacto: true,
  };

  it("orden título→alias: cuando las dos promociones aplican a ids distintos, gana el alias en el primer puesto", () => {
    // id 1 matchea el título completo (REGLA 1); id 2 es el alias explícito
    // de fuente_id (REGLA 2). Alias tiene que terminar ADELANTE del match
    // de título — se aplica DESPUÉS, ver el porqué en el JSDoc de
    // aplicarPromocionAlias.
    const datosCandidatos: DatosCandidatoLey[] = [
      { id: 1, titulo: "INCLUSION FINANCIERA", vigencia: "vigente" },
      { id: 2, titulo: "OTRA NORMA", vigencia: "vigente" },
      { id: 3, titulo: "TERCERA NORMA", vigencia: "vigente" },
    ];

    const { ordenados, insertado } = rankearLeyes(
      {
        ftsIds: [3, 1],
        semIds: [],
        datosCandidatos,
        promovidos: new Map(),
        idPromovido: 2,
        queryNormalizada: "inclusion financiera",
      },
      OPCIONES
    );

    expect(ordenados[0]).toBe(2); // el alias gana el primer puesto
    expect(ordenados[1]).toBe(1); // el match de título queda segundo (promovido dentro del resto)
    expect(insertado).toBe(true); // el id 2 no venía de ninguna rama
  });
});
