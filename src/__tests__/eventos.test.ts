import { describe, it, expect } from "vitest";
import { validarEvento, MAX_DWELL_MS, MAX_POSICION } from "../api/eventos";

const clickBase = {
  tipo: "click",
  q: "despido indirecto",
  endpoint: "articulos",
  fuenteId: "parlamento-ley-19889",
};

const dwellBase = {
  tipo: "dwell",
  q: "despido indirecto",
  endpoint: "leyes",
  fuenteId: "parlamento-ley-19889",
  dwellMs: 45_000,
};

const informeBase = {
  tipo: "informe",
  q: "",
  endpoint: "informe",
  fuenteId: "parlamento-ley-19889",
};

describe("validarEvento", () => {
  it("acepta un click mínimo (sin articuloId/posicion)", () => {
    const r = validarEvento(clickBase);
    expect(r).toEqual({
      ok: true,
      evento: {
        tipo: "click",
        q: "despido indirecto",
        endpoint: "articulos",
        fuenteId: "parlamento-ley-19889",
        articuloId: null,
        posicion: null,
        dwellMs: null,
      },
    });
  });

  it("acepta un click completo con articuloId y posicion", () => {
    const r = validarEvento({ ...clickBase, articuloId: 123, posicion: 4 });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.evento.articuloId).toBe(123);
      expect(r.evento.posicion).toBe(4);
    }
  });

  it("acepta un dwell válido", () => {
    const r = validarEvento(dwellBase);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.evento.dwellMs).toBe(45_000);
  });

  it("acepta query identificador-only (a diferencia de feedback)", () => {
    const r = validarEvento({ ...clickBase, q: "ley 19889" });
    expect(r.ok).toBe(true);
  });

  it("trimea q y fuenteId", () => {
    const r = validarEvento({ ...clickBase, q: "  despido  ", fuenteId: " parlamento-ley-1 " });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.evento.q).toBe("despido");
      expect(r.evento.fuenteId).toBe("parlamento-ley-1");
    }
  });

  it("rechaza tipo inválido o ausente", () => {
    expect(validarEvento({ ...clickBase, tipo: "hover" }).ok).toBe(false);
    expect(validarEvento({ ...clickBase, tipo: undefined }).ok).toBe(false);
  });

  it("rechaza endpoint inválido", () => {
    expect(validarEvento({ ...clickBase, endpoint: "jurisprudencia" }).ok).toBe(false);
    expect(validarEvento({ ...clickBase, endpoint: undefined }).ok).toBe(false);
  });

  it("rechaza q vacía, solo espacios o de más de 500 caracteres", () => {
    expect(validarEvento({ ...clickBase, q: "" }).ok).toBe(false);
    expect(validarEvento({ ...clickBase, q: "   " }).ok).toBe(false);
    expect(validarEvento({ ...clickBase, q: "a".repeat(501) }).ok).toBe(false);
    expect(validarEvento({ ...clickBase, q: 42 }).ok).toBe(false);
  });

  it("rechaza fuenteId vacío, con mayúsculas, caracteres raros o demasiado largo", () => {
    expect(validarEvento({ ...clickBase, fuenteId: "" }).ok).toBe(false);
    expect(validarEvento({ ...clickBase, fuenteId: "Parlamento-Ley-1" }).ok).toBe(false);
    expect(validarEvento({ ...clickBase, fuenteId: "ley 1; DROP TABLE" }).ok).toBe(false);
    expect(validarEvento({ ...clickBase, fuenteId: "a".repeat(101) }).ok).toBe(false);
  });

  it("rechaza fuenteId no-string (coerce a '' por el ternario, cae en el mismo error)", () => {
    const r = validarEvento({ ...clickBase, fuenteId: 12345 });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe("fuenteId inválido");
  });

  it("rechaza articuloId no entero, negativo, cero o en un dwell", () => {
    expect(validarEvento({ ...clickBase, articuloId: 1.5 }).ok).toBe(false);
    expect(validarEvento({ ...clickBase, articuloId: -1 }).ok).toBe(false);
    expect(validarEvento({ ...clickBase, articuloId: 0 }).ok).toBe(false);
    expect(validarEvento({ ...clickBase, articuloId: "3" }).ok).toBe(false);
    expect(validarEvento({ ...dwellBase, articuloId: 3 }).ok).toBe(false);
  });

  it("rechaza posicion 0, fuera de rango, no entera o en un dwell", () => {
    expect(validarEvento({ ...clickBase, posicion: 0 }).ok).toBe(false);
    expect(validarEvento({ ...clickBase, posicion: MAX_POSICION + 1 }).ok).toBe(false);
    expect(validarEvento({ ...clickBase, posicion: 2.7 }).ok).toBe(false);
    expect(validarEvento({ ...dwellBase, posicion: 1 }).ok).toBe(false);
    expect(validarEvento({ ...clickBase, posicion: MAX_POSICION }).ok).toBe(true);
  });

  it("exige dwellMs entero >= 0 en tipo dwell", () => {
    expect(validarEvento({ ...dwellBase, dwellMs: undefined }).ok).toBe(false);
    expect(validarEvento({ ...dwellBase, dwellMs: -1 }).ok).toBe(false);
    expect(validarEvento({ ...dwellBase, dwellMs: 1000.5 }).ok).toBe(false);
    expect(validarEvento({ ...dwellBase, dwellMs: "5000" }).ok).toBe(false);
    expect(validarEvento({ ...dwellBase, dwellMs: 0 }).ok).toBe(true);
  });

  it("capea dwellMs a 30 minutos en vez de rechazarlo", () => {
    const r = validarEvento({ ...dwellBase, dwellMs: 45 * 60 * 1000 });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.evento.dwellMs).toBe(MAX_DWELL_MS);
  });

  it("rechaza dwellMs en un click", () => {
    expect(validarEvento({ ...clickBase, dwellMs: 1000 }).ok).toBe(false);
  });

  it("acepta un informe con q vacía (copiar sin pregunta es válido)", () => {
    const r = validarEvento(informeBase);
    expect(r).toEqual({
      ok: true,
      evento: {
        tipo: "informe",
        q: "",
        endpoint: "informe",
        fuenteId: "parlamento-ley-19889",
        articuloId: null,
        posicion: null,
        dwellMs: null,
      },
    });
  });

  it("acepta un informe con pregunta escrita", () => {
    const r = validarEvento({ ...informeBase, q: "¿puedo despedir sin causa?" });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.evento.q).toBe("¿puedo despedir sin causa?");
  });

  it("rechaza dwell con q vacía (regresión: informe no afloja esta regla en click/dwell)", () => {
    expect(validarEvento({ ...dwellBase, q: "" }).ok).toBe(false);
    expect(validarEvento({ ...dwellBase, q: "   " }).ok).toBe(false);
  });

  it("rechaza informe con articuloId, posicion o dwellMs", () => {
    expect(validarEvento({ ...informeBase, articuloId: 1 }).ok).toBe(false);
    expect(validarEvento({ ...informeBase, posicion: 1 }).ok).toBe(false);
    expect(validarEvento({ ...informeBase, dwellMs: 1000 }).ok).toBe(false);
  });

  it("rechaza click con endpoint 'informe'", () => {
    expect(validarEvento({ ...clickBase, endpoint: "informe" }).ok).toBe(false);
  });

  it("rechaza informe con endpoint 'leyes' o 'articulos'", () => {
    expect(validarEvento({ ...informeBase, endpoint: "leyes" }).ok).toBe(false);
    expect(validarEvento({ ...informeBase, endpoint: "articulos" }).ok).toBe(false);
  });

  it("rechaza fuenteId inválido en un informe", () => {
    expect(validarEvento({ ...informeBase, fuenteId: "" }).ok).toBe(false);
    expect(validarEvento({ ...informeBase, fuenteId: "Parlamento-Ley-1" }).ok).toBe(false);
  });

  it("rechaza bodies no-objeto sin lanzar excepción", () => {
    expect(validarEvento(null).ok).toBe(false);
    expect(validarEvento(undefined).ok).toBe(false);
    expect(validarEvento("texto").ok).toBe(false);
    expect(validarEvento([clickBase]).ok).toBe(false);
    expect(validarEvento(7).ok).toBe(false);
  });
});
