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
  it("respeta topK: un resaltado más allá del topK no cuenta", async () => {
    const consultas: ConsultaFragmento[] = [{ q: "a" }];
    const buscar = fakeBuscar({
      a: [res("sin"), res("sin"), res("sin"), res("con <b>match</b>")],
    });
    const medicion = await medirResaltado(consultas, buscar, 3);
    expect(medicion.porConsulta[0].resaltados).toBe(0);
    expect(medicion.porConsulta[0].considerados).toBe(3);
  });

  // Cubre el fix de conArticulo: `!== null` daba true para `undefined` (lo que manda
  // origin/main, que no tiene el campo `articulo`), así que el harness mentía diciendo
  // que un server pre-fix sí traía artículo. Con `!= null` un `articulo: undefined`
  // queda afuera, igual que `null`.
  it("conArticulo NO cuenta un `articulo: undefined` (server sin ese campo, ej. origin/main)", async () => {
    const consultas: ConsultaFragmento[] = [{ q: "a" }];
    const sinCampoArticulo = { fuente_id: "x", fragmento: "con <b>x</b>" } as unknown as ResultadoBusqueda;
    const buscar = fakeBuscar({
      a: [res("con <b>y</b>", "227"), sinCampoArticulo],
    });
    const medicion = await medirResaltado(consultas, buscar);
    expect(medicion.porConsulta[0].conArticulo).toBe(1);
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
