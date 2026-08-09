/**
 * Tests de medirResaltado/compararAB (eval/fragmento.ts) con una `buscar`
 * FALSA — sin DB, sin HTTP.
 */
import { describe, it, expect } from "vitest";
import { medirResaltado, compararAB, type BuscarFragmentosFn, type ResultadoBusqueda } from "../eval/fragmento.js";
import type { ConsultaFragmento } from "../eval/consultas-fragmento.js";

const fakeBuscar = (mapa: Record<string, ResultadoBusqueda[]>): BuscarFragmentosFn => async (q) => mapa[q] ?? [];

const res = (fragmento: string | null, articulo: string | null = null, fuenteId = "x"): ResultadoBusqueda => ({
  fuente_id: fuenteId,
  fragmento,
  articulo,
});

describe("medirResaltado", () => {
  it("cuenta solo los fragmentos con <b>", async () => {
    const consultas: ConsultaFragmento[] = [{ q: "a" }];
    const buscar = fakeBuscar({
      a: [res("sin resaltar"), res("con <b>resaltado</b>"), res("otro <b>match</b>")],
    });
    const medicion = await medirResaltado(consultas, buscar);
    expect(medicion.porConsulta[0].resaltados).toBe(2);
    expect(medicion.resaltados).toBe(2);
  });

  it("respeta topK: un resaltado más allá del topK no cuenta", async () => {
    const consultas: ConsultaFragmento[] = [{ q: "a" }];
    const buscar = fakeBuscar({
      a: [res("sin"), res("sin"), res("sin"), res("con <b>match</b>")],
    });
    const medicion = await medirResaltado(consultas, buscar, 3);
    expect(medicion.porConsulta[0].resaltados).toBe(0);
    expect(medicion.porConsulta[0].considerados).toBe(3);
  });

  it("considerados = min(topK, cantidad devuelta) cuando la API devuelve menos que topK", async () => {
    const consultas: ConsultaFragmento[] = [{ q: "a" }];
    const buscar = fakeBuscar({ a: [res("con <b>match</b>")] });
    const medicion = await medirResaltado(consultas, buscar, 5);
    expect(medicion.porConsulta[0].considerados).toBe(1);
    expect(medicion.porConsulta[0].resaltados).toBe(1);
  });

  it("fragmento null y fragmento vacío no cuentan como resaltado ni rompen", async () => {
    const consultas: ConsultaFragmento[] = [{ q: "a" }];
    const buscar = fakeBuscar({ a: [res(null), res("")] });
    const medicion = await medirResaltado(consultas, buscar);
    expect(medicion.porConsulta[0].resaltados).toBe(0);
    expect(medicion.porConsulta[0].considerados).toBe(2);
  });

  it("conArticulo cuenta los `articulo` no nulos", async () => {
    const consultas: ConsultaFragmento[] = [{ q: "a" }];
    const buscar = fakeBuscar({
      a: [res("con <b>x</b>", "227"), res("con <b>y</b>", null), res("con <b>z</b>", "44")],
    });
    const medicion = await medirResaltado(consultas, buscar);
    expect(medicion.porConsulta[0].conArticulo).toBe(2);
  });

  it("lista vacía: porcentaje 0, sin dividir por cero", async () => {
    const medicion = await medirResaltado([], fakeBuscar({}));
    expect(medicion.considerados).toBe(0);
    expect(medicion.resaltados).toBe(0);
    expect(medicion.porcentaje).toBe(0);
    expect(medicion.porConsulta).toEqual([]);
  });

  it("porcentaje = resaltados/considerados sobre el total", async () => {
    const consultas: ConsultaFragmento[] = [{ q: "a" }, { q: "b" }];
    const buscar = fakeBuscar({
      a: [res("con <b>x</b>"), res("sin")],
      b: [res("con <b>y</b>"), res("con <b>z</b>")],
    });
    const medicion = await medirResaltado(consultas, buscar);
    expect(medicion.resaltados).toBe(3);
    expect(medicion.considerados).toBe(4);
    expect(medicion.porcentaje).toBeCloseTo(3 / 4);
  });

  it("un <b> sin </b> no cuenta como resaltado; <b>x</b> sí", async () => {
    const consultas: ConsultaFragmento[] = [{ q: "a" }];
    const buscar = fakeBuscar({
      a: [res("texto con <b> suelto, nunca cerrado"), res("<b>x</b>")],
    });
    const medicion = await medirResaltado(consultas, buscar);
    expect(medicion.porConsulta[0].resaltados).toBe(1);
  });

  it("preserva los ids en orden", async () => {
    const consultas: ConsultaFragmento[] = [{ q: "a" }];
    const buscar = fakeBuscar({
      a: [res("con <b>x</b>", null, "uno"), res("sin", null, "dos"), res("sin", null, "tres")],
    });
    const medicion = await medirResaltado(consultas, buscar);
    expect(medicion.porConsulta[0].ids).toEqual(["uno", "dos", "tres"]);
  });

  it("guarda TODOS los ids devueltos, no solo los del topK", async () => {
    const consultas: ConsultaFragmento[] = [{ q: "a" }];
    const buscar = fakeBuscar({
      a: [
        res("sin", null, "1"),
        res("sin", null, "2"),
        res("sin", null, "3"),
        res("sin", null, "4"),
        res("sin", null, "5"),
        res("sin", null, "6"),
      ],
    });
    const medicion = await medirResaltado(consultas, buscar, 3);
    expect(medicion.porConsulta[0].considerados).toBe(3);
    expect(medicion.porConsulta[0].ids.length).toBe(6);
  });
});

describe("compararAB", () => {
  it("marca mejoro / empeoro / igual por consulta y cuenta el resumen", async () => {
    const consultas: ConsultaFragmento[] = [{ q: "mejora" }, { q: "empeora" }, { q: "igual" }];
    const a = await medirResaltado(
      consultas,
      fakeBuscar({
        mejora: [res("con <b>x</b>"), res("sin")],
        empeora: [res("sin"), res("sin")],
        igual: [res("con <b>x</b>"), res("sin")],
      }),
    );
    const b = await medirResaltado(
      consultas,
      fakeBuscar({
        mejora: [res("sin"), res("sin")],
        empeora: [res("con <b>x</b>"), res("sin")],
        igual: [res("con <b>x</b>"), res("sin")],
      }),
    );

    const comparacion = compararAB(a, b);
    expect(comparacion.mejoraron).toBe(1);
    expect(comparacion.empeoraron).toBe(1);
    expect(comparacion.iguales).toBe(1);

    const porQ = new Map(comparacion.porConsulta.map((c) => [c.q, c]));
    expect(porQ.get("mejora")?.estado).toBe("mejoro");
    expect(porQ.get("empeora")?.estado).toBe("empeoro");
    expect(porQ.get("igual")?.estado).toBe("igual");
  });

  it("tira Error si los sets de consultas no coinciden", async () => {
    const a = await medirResaltado([{ q: "solo-a" }], fakeBuscar({ "solo-a": [res("con <b>x</b>")] }));
    const b = await medirResaltado([{ q: "solo-b" }], fakeBuscar({ "solo-b": [res("con <b>x</b>")] }));
    expect(() => compararAB(a, b)).toThrow();
  });

  it("tira Error si el lado A trae una q duplicada", async () => {
    const consultas: ConsultaFragmento[] = [{ q: "repetida" }, { q: "repetida" }];
    const a = await medirResaltado(
      consultas,
      fakeBuscar({ repetida: [res("con <b>x</b>")] }),
    );
    const b = await medirResaltado(
      [{ q: "repetida" }],
      fakeBuscar({ repetida: [res("con <b>x</b>")] }),
    );
    expect(() => compararAB(a, b)).toThrow(/duplicadas/);
  });

  it("reporta consideradosA y consideradosB por separado", async () => {
    const consultas: ConsultaFragmento[] = [{ q: "a" }];
    const a = await medirResaltado(
      consultas,
      fakeBuscar({ a: [res("con <b>x</b>", null, "1"), res("sin", null, "2"), res("sin", null, "3")] }),
      5,
    );
    const b = await medirResaltado(consultas, fakeBuscar({ a: [res("con <b>x</b>", null, "1")] }), 5);
    const comparacion = compararAB(a, b);
    expect(comparacion.porConsulta[0].consideradosA).toBe(3);
    expect(comparacion.porConsulta[0].consideradosB).toBe(1);
  });

  it("mismoOrden: true y distintoOrden: 0 cuando los dos lados devuelven los mismos ids en el mismo orden", async () => {
    const consultas: ConsultaFragmento[] = [{ q: "a" }];
    const a = await medirResaltado(
      consultas,
      fakeBuscar({ a: [res("con <b>x</b>", null, "1"), res("sin", null, "2")] }),
    );
    const b = await medirResaltado(consultas, fakeBuscar({ a: [res("sin", null, "1"), res("sin", null, "2")] }));
    const comparacion = compararAB(a, b);
    expect(comparacion.porConsulta[0].mismoOrden).toBe(true);
    expect(comparacion.distintoOrden).toBe(0);
  });

  it("detecta una permutación: mismos ids, distinto orden → mismoOrden: false", async () => {
    const consultas: ConsultaFragmento[] = [{ q: "a" }];
    const a = await medirResaltado(
      consultas,
      fakeBuscar({ a: [res("sin", null, "1"), res("sin", null, "2")] }),
    );
    const b = await medirResaltado(consultas, fakeBuscar({ a: [res("sin", null, "2"), res("sin", null, "1")] }));
    const comparacion = compararAB(a, b);
    expect(comparacion.porConsulta[0].mismoOrden).toBe(false);
    expect(comparacion.distintoOrden).toBe(1);
  });

  it("mismoOrden: false cuando un lado devolvió más ids que el otro", async () => {
    const consultas: ConsultaFragmento[] = [{ q: "a" }];
    const a = await medirResaltado(
      consultas,
      fakeBuscar({ a: [res("sin", null, "1"), res("sin", null, "2"), res("sin", null, "3")] }),
    );
    const b = await medirResaltado(consultas, fakeBuscar({ a: [res("sin", null, "1"), res("sin", null, "2")] }));
    const comparacion = compararAB(a, b);
    expect(comparacion.porConsulta[0].mismoOrden).toBe(false);
  });
});
