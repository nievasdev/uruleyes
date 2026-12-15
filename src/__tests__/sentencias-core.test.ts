/**
 * Tests del extractor puro de citas normativas de textos de sentencias
 * (sentencias-core.ts). Sin IO, sin red, sin DB.
 */
import { describe, it, expect } from "vitest";
import { extraerCitas, expandirAnioCorto } from "../ingesta/sentencias/core";

describe("extraerCitas", () => {
  it("extrae artículo + ley: 'artículo 64 de la ley 19.315'", () => {
    const citas = extraerCitas("Vistos los autos, conforme al artículo 64 de la ley 19.315...");
    expect(citas).toHaveLength(1);
    expect(citas[0]).toMatchObject({
      tipoNorma: "ley",
      numeroNorma: 19315,
      articulo: "64",
    });
  });

  it("reconoce abreviaturas 'art.' y 'arts.' con y sin punto de millar", () => {
    const c1 = extraerCitas("art. 130 de la ley 19315");
    expect(c1).toHaveLength(1);
    expect(c1[0].articulo).toBe("130");
    expect(c1[0].numeroNorma).toBe(19315);

    const c2 = extraerCitas("arts. 130 de la ley 19.315");
    expect(c2).toHaveLength(1);
    expect(c2[0].articulo).toBe("130");
    expect(c2[0].numeroNorma).toBe(19315);
  });

  it("'Ley Nº 18.331' sin artículo", () => {
    const citas = extraerCitas("de acuerdo a la Ley Nº 18.331 sobre protección de datos");
    expect(citas).toHaveLength(1);
    expect(citas[0]).toMatchObject({
      tipoNorma: "ley",
      numeroNorma: 18331,
      articulo: null,
    });
  });

  it("misma ley citada con artículo y a secas: no duplica la versión sin artículo", () => {
    const texto = "el artículo 64 de la ley 19.315 establece... conforme a la ley 19.315 citada.";
    const citas = extraerCitas(texto);
    const deLaLey = citas.filter(c => c.tipoNorma === "ley" && c.numeroNorma === 19315);
    expect(deLaLey).toHaveLength(1);
    expect(deLaLey[0].articulo).toBe("64");
  });

  it("'decreto 324/007' → numero 324, año 2007", () => {
    const citas = extraerCitas("según el decreto 324/007 del Poder Ejecutivo");
    expect(citas).toHaveLength(1);
    expect(citas[0]).toMatchObject({
      tipoNorma: "decreto",
      numeroNorma: 324,
      anioNorma: 2007,
      articulo: null,
    });
  });

  it("'decreto Nº 500/991' → año 1991", () => {
    const citas = extraerCitas("decreto Nº 500/991");
    expect(citas).toHaveLength(1);
    expect(citas[0]).toMatchObject({
      tipoNorma: "decreto",
      numeroNorma: 500,
      anioNorma: 1991,
    });
  });

  it("keeps decrees with the same number but different years as separate citations (#1)", () => {
    const citas = extraerCitas("decreto 324/2007 y decreto 324/2008");
    expect(citas).toHaveLength(2);
    expect(citas[0]).toMatchObject({ tipoNorma: "decreto", numeroNorma: 324, anioNorma: 2007 });
    expect(citas[1]).toMatchObject({ tipoNorma: "decreto", numeroNorma: 324, anioNorma: 2008 });
  });

  it("still deduplicates the same decree cited twice", () => {
    const citas = extraerCitas("decreto 324/007 y, nuevamente, decreto Nº 324/2007");
    expect(citas).toHaveLength(1);
    expect(citas[0]).toMatchObject({ tipoNorma: "decreto", numeroNorma: 324, anioNorma: 2007 });
  });

  it("'decreto-ley 14.219' → tipoNorma decreto_ley, y NO aparece también como ley", () => {
    const citas = extraerCitas("conforme al decreto-ley 14.219 y sus modificativas");
    expect(citas).toHaveLength(1);
    expect(citas[0]).toMatchObject({
      tipoNorma: "decreto_ley",
      numeroNorma: 14219,
      articulo: null,
    });
    expect(citas.some(c => c.tipoNorma === "ley" && c.numeroNorma === 14219)).toBe(false);
  });

  it("'art. 1595 del Código Civil' → codigo-civil con artículo", () => {
    const citas = extraerCitas("lo dispuesto en el art. 1595 del Código Civil");
    expect(citas).toHaveLength(1);
    expect(citas[0]).toMatchObject({
      tipoNorma: "codigo",
      codigo: "codigo-civil",
      articulo: "1595",
    });
  });

  it("'el C.G.P.' y 'código general del proceso' se reconocen como codigo-general-del-proceso", () => {
    const c1 = extraerCitas("de acuerdo con el C.G.P. vigente");
    expect(c1).toHaveLength(1);
    expect(c1[0]).toMatchObject({ tipoNorma: "codigo", codigo: "codigo-general-del-proceso" });

    const c2 = extraerCitas("conforme al código general del proceso");
    expect(c2).toHaveLength(1);
    expect(c2[0]).toMatchObject({ tipoNorma: "codigo", codigo: "codigo-general-del-proceso" });
  });

  it("código citado con artículo y a secas: no duplica la versión sin artículo", () => {
    const texto = "el art. 1595 del Código Civil dispone... según el Código Civil.";
    const citas = extraerCitas(texto);
    const delCodigo = citas.filter(c => c.tipoNorma === "codigo" && c.codigo === "codigo-civil");
    expect(delCodigo).toHaveLength(1);
    expect(delCodigo[0].articulo).toBe("1595");
  });

  it("'art. 72 de la Constitución' → constitucion con artículo", () => {
    const citas = extraerCitas("en virtud del art. 72 de la Constitución");
    expect(citas).toHaveLength(1);
    expect(citas[0]).toMatchObject({
      tipoNorma: "constitucion",
      numeroNorma: null,
      articulo: "72",
    });
  });

  it("'Constitución de la República' sin artículo", () => {
    const citas = extraerCitas("conforme a la Constitución de la República");
    expect(citas).toHaveLength(1);
    expect(citas[0]).toMatchObject({
      tipoNorma: "constitucion",
      numeroNorma: null,
      articulo: null,
    });
  });

  it("texto sin ninguna cita normativa devuelve []", () => {
    expect(extraerCitas("Los autos fueron vistos y considerados por el Tribunal.")).toEqual([]);
  });

  it("números implausibles no generan citas: 'ley 5' y 'ley 999.999'", () => {
    expect(extraerCitas("conforme a la ley 5 de este código")).toEqual([]);
    expect(extraerCitas("conforme a la ley 999.999")).toEqual([]);
  });

  it("la misma cita repetida dos veces en el texto se deduplica", () => {
    const texto = "Ley Nº 18.331... más adelante se cita de nuevo la Ley Nº 18.331.";
    const citas = extraerCitas(texto);
    expect(citas).toHaveLength(1);
  });

  it("citaTexto contiene el fragmento original de la cita", () => {
    const texto = "conforme al artículo 64 de la ley 19.315 sobre la materia";
    const citas = extraerCitas(texto);
    expect(citas[0].citaTexto).toContain("64");
    expect(citas[0].citaTexto).toContain("19.315");
  });

  it("texto con varias citas de distinto tipo devuelve las 4, en orden de aparición", () => {
    const texto =
      "Conforme al art. 3 de la ley 19.889, decreto 324/007, el Código Civil y la Constitución de la República establecen lo pertinente.";
    const citas = extraerCitas(texto);
    expect(citas).toHaveLength(4);
    expect(citas.map(c => c.tipoNorma)).toEqual(["ley", "decreto", "codigo", "constitucion"]);
    expect(citas[0]).toMatchObject({ tipoNorma: "ley", numeroNorma: 19889, articulo: "3" });
    expect(citas[1]).toMatchObject({ tipoNorma: "decreto", numeroNorma: 324, anioNorma: 2007 });
    expect(citas[2]).toMatchObject({ tipoNorma: "codigo", codigo: "codigo-civil" });
    expect(citas[3]).toMatchObject({ tipoNorma: "constitucion", numeroNorma: null });
  });

  it("dos artículos distintos de la misma ley generan dos citas (la clave de dedup incluye el artículo)", () => {
    const texto = "el art. 64 de la ley 19.315 dispone X, mientras que el art. 130 de la ley 19.315 dispone Y.";
    const citas = extraerCitas(texto);
    const deLaLey = citas.filter(c => c.tipoNorma === "ley" && c.numeroNorma === 19315);
    expect(deLaLey).toHaveLength(2);
    expect(deLaLey.map(c => c.articulo)).toEqual(["64", "130"]);
  });

  it("'C.P.P.' y 'código del proceso penal' se reconocen como codigo-del-proceso-penal", () => {
    const c1 = extraerCitas("conforme al C.P.P. vigente");
    expect(c1).toHaveLength(1);
    expect(c1[0]).toMatchObject({ tipoNorma: "codigo", codigo: "codigo-del-proceso-penal" });

    const c2 = extraerCitas("conforme al código del proceso penal");
    expect(c2).toHaveLength(1);
    expect(c2[0]).toMatchObject({ tipoNorma: "codigo", codigo: "codigo-del-proceso-penal" });
  });

  it("'código de la niñez y adolescencia' se reconoce como codigo-de-la-ninez-y-adolescencia", () => {
    const citas = extraerCitas("conforme al código de la niñez y adolescencia");
    expect(citas).toHaveLength(1);
    expect(citas[0]).toMatchObject({ tipoNorma: "codigo", codigo: "codigo-de-la-ninez-y-adolescencia" });
  });

  it("citaTexto nunca supera 160 caracteres, incluso con una cita muy larga", () => {
    const numeroLargo = "1".repeat(300);
    const texto =
      "Prefacio largo de relleno. ".repeat(5) +
      `art. ${numeroLargo} de la ley 19.315` +
      " Epílogo largo de relleno.".repeat(5);
    const citas = extraerCitas(texto);
    expect(citas.length).toBeGreaterThan(0);
    for (const c of citas) {
      expect(c.citaTexto.length).toBeLessThanOrEqual(160);
    }
  });

  it("'decreto ley 14.219' (con espacio) → tipoNorma decreto_ley y no aparece también como ley", () => {
    const citas = extraerCitas("conforme al decreto ley 14.219 y sus modificativas");
    expect(citas).toHaveLength(1);
    expect(citas[0]).toMatchObject({
      tipoNorma: "decreto_ley",
      numeroNorma: 14219,
      articulo: null,
    });
    expect(citas.some(c => c.tipoNorma === "ley" && c.numeroNorma === 14219)).toBe(false);
  });

  it("'decreto  ley 14.219' (con doble espacio) → tipoNorma decreto_ley y no aparece también como ley (lookbehind de ancho variable)", () => {
    const citas = extraerCitas("conforme al decreto  ley 14.219 y sus modificativas");
    expect(citas).toHaveLength(1);
    expect(citas[0]).toMatchObject({
      tipoNorma: "decreto_ley",
      numeroNorma: 14219,
      articulo: null,
    });
    expect(citas.some(c => c.tipoNorma === "ley" && c.numeroNorma === 14219)).toBe(false);
  });
});

describe("expandirAnioCorto", () => {
  it("año de 4 dígitos se devuelve tal cual: '2007' → 2007", () => {
    expect(expandirAnioCorto("2007")).toBe(2007);
  });

  it("'007' → 2007", () => {
    expect(expandirAnioCorto("007")).toBe(2007);
  });

  it("'991' → 1991", () => {
    expect(expandirAnioCorto("991")).toBe(1991);
  });

  it("'85' → 1985", () => {
    expect(expandirAnioCorto("85")).toBe(1985);
  });

  it("'12' → 2012", () => {
    expect(expandirAnioCorto("12")).toBe(2012);
  });

  it("'998' → 1998", () => {
    expect(expandirAnioCorto("998")).toBe(1998);
  });

  it("'garbage' → null", () => {
    expect(expandirAnioCorto("garbage")).toBeNull();
  });

  it("'150' → null (el rango 100-899 no es un año expandible válido)", () => {
    expect(expandirAnioCorto("150")).toBeNull();
  });
});
