/**
 * Tests de titulo-matching.ts — reglas de coincidencia de título para
 * /api/buscar/leyes. Puro: sin DB ni HTTP.
 */
import { describe, it, expect } from "vitest";
import { esModificatoria, tituloPromovible } from "../api/buscar/titulo-matching";

describe("esModificatoria", () => {
  it("un título que arranca con 'modificaciones' es modificatoria", () => {
    expect(esModificatoria("MODIFICACIONES DE LA LEY 19.210. LEY DE INCLUSION FINANCIERA")).toBe(true);
  });

  it("NO es modificatoria si 'modificacion' aparece en un segmento que no es el primero — caso ley 19580", () => {
    // "modificacion" aparece en el SEGUNDO segmento, no al principio del
    // título completo: sin el ancla `^`, esta ley (la norma central de
    // violencia de género) quedaría marcada como modificatoria y penalizada.
    const titulo =
      "LEY DE VIOLENCIA HACIA LAS MUJERES BASADA EN GENERO. MODIFICACION A DISPOSICIONES DEL CODIGO CIVIL Y CODIGO PENAL. DEROGACION DE LOS ARTS. 24 A 29 DE LA LEY 17.514";
    expect(esModificatoria(titulo)).toBe(false);
  });
});

describe("tituloPromovible", () => {
  it("SÍ promueve: 'LEY DE INCLUSION FINANCIERA' vs 'inclusion financiera' — el prefijo 'ley de' se pela", () => {
    expect(tituloPromovible("LEY DE INCLUSION FINANCIERA", "inclusion financiera")).toBe(true);
  });

  it("SÍ promueve: 'SOCIEDADES COMERCIALES' vs 'sociedades comerciales' — título completo sin prefijo, igual a la query", () => {
    expect(tituloPromovible("SOCIEDADES COMERCIALES", "sociedades comerciales")).toBe(true);
  });

  it("SÍ promueve: 'LEY DE SOCIEDADES COMERCIALES' vs 'sociedades comerciales' — el prefijo 'ley de' se pela y sigue coincidiendo", () => {
    expect(tituloPromovible("LEY DE SOCIEDADES COMERCIALES", "sociedades comerciales")).toBe(true);
  });

  it("SÍ promueve: 'Código Civil' vs 'codigo civil' — normaliza mayúsculas/tildes", () => {
    expect(tituloPromovible("Código Civil", "codigo civil")).toBe(true);
  });

  it("NO promueve la modificatoria 'MODIFICACIONES DE LA LEY 19.210. LEY DE INCLUSION FINANCIERA'", () => {
    expect(
      tituloPromovible(
        "MODIFICACIONES DE LA LEY 19.210. LEY DE INCLUSION FINANCIERA",
        "inclusion financiera"
      )
    ).toBe(false);
  });

  it("NO promueve la prórroga 'PRORROGA DE LA VIGENCIA DE LOS ARTS. 35, 36, 39, 40, 41 Y 43 DE LA LEY 19.210. LEY DE INCLUSION FINANCIERA'", () => {
    expect(
      tituloPromovible(
        "PRORROGA DE LA VIGENCIA DE LOS ARTS. 35, 36, 39, 40, 41 Y 43 DE LA LEY 19.210. LEY DE INCLUSION FINANCIERA",
        "inclusion financiera"
      )
    ).toBe(false);
  });

  // Regresión que se quiere impedir: la versión anterior también promovía
  // cuando algún SEGMENTO del título (no el título completo) coincidía con
  // la query. Se probó contra 120 queries reales del log de producción y
  // esa promoción por segmento empeoró 3 de ellas (ver la cabecera de
  // titulo-matching.ts para el detalle completo). Estos son esos casos.

  it("NO promueve 'LEY DE MUERTE DIGNA; EUTANASIA' vs 'eutanasia' — coincide solo por segmento", () => {
    // No perjudica: esta ley ya sale PRIMERA por FTS sin ninguna promoción
    // (medido), así que no promoverla acá no la entierra.
    expect(tituloPromovible("LEY DE MUERTE DIGNA; EUTANASIA", "eutanasia")).toBe(false);
  });

  it("NO promueve 'TRABAJADORES. REGIMEN LABORAL. DESCANSO SEMANAL. SEMANA INGLESA' vs 'semana inglesa' — coincide solo por segmento", () => {
    // No perjudica: esta ley ya sale PRIMERA por FTS sin ninguna promoción
    // (medido), así que no promoverla acá no la entierra.
    expect(
      tituloPromovible(
        "TRABAJADORES. REGIMEN LABORAL. DESCANSO SEMANAL. SEMANA INGLESA",
        "semana inglesa"
      )
    ).toBe(false);
  });

  it("NO promueve 'DENOMINACION DE LICEO PUBLICO. LIBERTAD. SAN JOSE' vs 'libertad' — caso real medido", () => {
    // Medido en prod: promover por segmento acá desplazaba las normas de
    // libertad provisional y sistema carcelario, porque "Libertad" es una
    // CIUDAD de San José, no el concepto jurídico buscado.
    expect(tituloPromovible("DENOMINACION DE LICEO PUBLICO. LIBERTAD. SAN JOSE", "libertad")).toBe(false);
  });

  it("NO promueve 'TRABAJO. PANADERIAS Y CONFITERIAS. REGULACION' vs 'trabajo' — caso real medido", () => {
    // Medido en prod: promover por segmento acá ponía esta norma sectorial
    // en el puesto 1 para la query "trabajo".
    expect(tituloPromovible("TRABAJO. PANADERIAS Y CONFITERIAS. REGULACION", "trabajo")).toBe(false);
  });

  it("NO promueve 'SEGURIDAD SOCIAL. SUELDO FICTO PATRONAL. REGIMEN JUBILATORIO' vs 'regimen jubilatorio' — caso real medido", () => {
    // Medido en prod: promover por segmento acá desplazaba la Ley de
    // Reforma de la Seguridad Social (junto con "ACTIVIDAD HIPICA. REGIMEN
    // JUBILATORIO", mismo problema).
    expect(
      tituloPromovible("SEGURIDAD SOCIAL. SUELDO FICTO PATRONAL. REGIMEN JUBILATORIO", "regimen jubilatorio")
    ).toBe(false);
  });

  it("NO promueve la ley 19580 vs 'codigo civil' — sin coincidencia alguna", () => {
    const titulo =
      "LEY DE VIOLENCIA HACIA LAS MUJERES BASADA EN GENERO. MODIFICACION A DISPOSICIONES DEL CODIGO CIVIL Y CODIGO PENAL. DEROGACION DE LOS ARTS. 24 A 29 DE LA LEY 17.514";
    expect(tituloPromovible(titulo, "codigo civil")).toBe(false);
  });
});
