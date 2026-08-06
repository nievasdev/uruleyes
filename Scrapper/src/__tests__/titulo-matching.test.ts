/**
 * Tests de titulo-matching.ts — reglas de coincidencia de título para
 * /api/buscar/leyes. Puro: sin DB ni HTTP.
 */
import { describe, it, expect } from "vitest";
import { tituloCoincideConQuery, esModificatoria } from "../titulo-matching";

describe("tituloCoincideConQuery", () => {
  it("coincide con el título completo tras sacar el prefijo 'ley de'", () => {
    expect(tituloCoincideConQuery("LEY DE INCLUSION FINANCIERA", "inclusion financiera")).toBe(true);
  });

  it("coincide con el título completo tras sacar el prefijo 'ley de' (sociedades comerciales)", () => {
    expect(tituloCoincideConQuery("LEY DE SOCIEDADES COMERCIALES", "sociedades comerciales")).toBe(true);
  });

  it("normaliza mayúsculas/tildes", () => {
    expect(tituloCoincideConQuery("Código Civil", "codigo civil")).toBe(true);
  });

  it("segmenta por ';' — 'eutanasia' matchea el segundo segmento, no el título entero", () => {
    expect(tituloCoincideConQuery("LEY DE MUERTE DIGNA; EUTANASIA", "eutanasia")).toBe(true);
  });

  it("segmenta por '.' — matchea el último segmento de un título largo", () => {
    expect(
      tituloCoincideConQuery(
        "TRABAJADORES. REGIMEN LABORAL. DESCANSO SEMANAL. SEMANA INGLESA",
        "semana inglesa"
      )
    ).toBe(true);
  });

  it("NO promueve por contención de substring — caso ley 19580 (violencia de género)", () => {
    // El segmento completo es "modificacion a disposiciones del codigo
    // civil y codigo penal" ≠ "codigo civil": con contención (.includes())
    // esto matchearía y promovería una norma de violencia de género como si
    // fuera de código civil. Con igualdad exacta de segmento, no.
    const titulo =
      "LEY DE VIOLENCIA HACIA LAS MUJERES BASADA EN GENERO. MODIFICACION A DISPOSICIONES DEL CODIGO CIVIL Y CODIGO PENAL. DEROGACION DE LOS ARTS. 24 A 29 DE LA LEY 17.514";
    expect(tituloCoincideConQuery(titulo, "codigo civil")).toBe(false);
    // Tampoco es "modificatoria" en el sentido penalizable: "modificacion"
    // aparece en el SEGUNDO segmento, no al principio del título completo.
    expect(esModificatoria(titulo)).toBe(false);
  });
});

describe("esModificatoria", () => {
  it("un título que arranca con 'modificaciones' es modificatoria", () => {
    expect(esModificatoria("MODIFICACIONES DE LA LEY 19.210. LEY DE INCLUSION FINANCIERA")).toBe(true);
  });
});

describe("hallazgo de diseño: título de modificatoria que también matchea por segmento", () => {
  it("'MODIFICACIONES DE LA LEY 19.210. LEY DE INCLUSION FINANCIERA' vs 'inclusion financiera'", () => {
    const titulo = "MODIFICACIONES DE LA LEY 19.210. LEY DE INCLUSION FINANCIERA";
    const resultado = tituloCoincideConQuery(titulo, "inclusion financiera");

    // Razonado con las reglas tal como están especificadas:
    // El título tiene 2 segmentos (separados por '.'):
    //   1) "modificaciones de la ley 19 210" (puntuación de "19.210" limpiada a "19 210")
    //   2) "ley de inclusion financiera" → tras sacar el prefijo "ley de " → "inclusion financiera"
    // El segundo segmento limpio ES IGUAL a la query "inclusion financiera"
    // → tituloCoincideConQuery da TRUE.
    //
    // Esto es una TENSIÓN DE DISEÑO conocida, no un bug: intuitivamente uno
    // esperaría que esta norma (que ES una modificatoria — esModificatoria
    // da true) NO se promocionara por título, porque es justamente el caso
    // que motivó la Regla 1 (la ley 19210 original queda enterrada bajo
    // modificatorias como esta). Pero la Regla 1 solo mira SEGMENTOS de
    // título por igualdad exacta, sin cruzar con esModificatoria — así que
    // una modificatoria cuyo título repite "Ley de X" en un segmento propio
    // también matchea. Se documenta acá tal como sale, sin hackear el test
    // para que dé lo "intuitivo": si en producción esto genera ruido, la
    // solución de diseño sería que server.ts excluya explícitamente a las
    // modificatorias de la promoción por título (no tocar acá).
    expect(resultado).toBe(true);
  });
});
