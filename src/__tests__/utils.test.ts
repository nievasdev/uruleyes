import { describe, it, expect } from "vitest";
import { extraerFuenteId } from "../comun/utils";
import { vectorALiteral } from "../comun/embeddings/core";

describe("extraerFuenteId", () => {
  it("construye el id canónico desde Numero_de_Ley string", () => {
    expect(extraerFuenteId({ Numero_de_Ley: "20403" })).toBe("parlamento-ley-20403");
  });

  it("acepta Numero_de_Ley numérico", () => {
    expect(extraerFuenteId({ Numero_de_Ley: 19889 })).toBe("parlamento-ley-19889");
  });

  it("recorta espacios", () => {
    expect(extraerFuenteId({ Numero_de_Ley: "  18331 " })).toBe("parlamento-ley-18331");
  });

  it("acepta la ley '0' (caso real del corpus)", () => {
    expect(extraerFuenteId({ Numero_de_Ley: "0" })).toBe("parlamento-ley-0");
  });

  it("devuelve null si falta o está vacío", () => {
    expect(extraerFuenteId({})).toBeNull();
    expect(extraerFuenteId({ Numero_de_Ley: "" })).toBeNull();
    expect(extraerFuenteId({ Numero_de_Ley: "   " })).toBeNull();
  });
});

describe("vectorALiteral", () => {
  it("formatea un vector como literal pgvector", () => {
    expect(vectorALiteral([0.1, 0.2, -0.3])).toBe("[0.1,0.2,-0.3]");
  });

  it("maneja el vector vacío", () => {
    expect(vectorALiteral([])).toBe("[]");
  });
});
