/**
 * Tests del motor de diff de versiones (data/norma-versions.ts), que alimenta
 * el "control de cambios" de la página de norma. Lógica pura.
 */
import { describe, it, expect } from "vitest";
import { diffWords, diffVersions, versionAtDate } from "../data/norma-versions";
import type { NormaVersion, NormaDetalle } from "../types";

describe("diffWords", () => {
  it("marca todo igual cuando los textos coinciden", () => {
    const d = diffWords("el gato negro", "el gato negro");
    expect(d.every((t) => t.t === "eq")).toBe(true);
    expect(d.map((t) => t.s).join("")).toBe("el gato negro");
  });

  it("detecta una palabra reemplazada (del + add)", () => {
    const d = diffWords("el gato negro", "el gato gris");
    expect(d.some((t) => t.t === "del" && t.s === "negro")).toBe(true);
    expect(d.some((t) => t.t === "add" && t.s === "gris")).toBe(true);
    // "el gato " permanece igual
    expect(d.some((t) => t.t === "eq" && t.s === "gato")).toBe(true);
  });

  it("texto agregado desde vacío es todo 'add'", () => {
    const d = diffWords("", "texto nuevo");
    expect(d.length).toBeGreaterThan(0);
    expect(d.every((t) => t.t === "add")).toBe(true);
  });

  it("texto eliminado hacia vacío es todo 'del'", () => {
    const d = diffWords("texto viejo", "");
    expect(d.every((t) => t.t === "del")).toBe(true);
  });

  it("reconstruye el texto original concatenando eq+del", () => {
    const d = diffWords("uno dos tres", "uno TRES");
    const original = d.filter((t) => t.t === "eq" || t.t === "del").map((t) => t.s).join("");
    expect(original).toBe("uno dos tres");
  });
});

function ver(id: string, date: string, articles: NormaVersion["articles"]): NormaVersion {
  return { id, date, dateLabel: date, kind: "mod", label: id, articles };
}

describe("diffVersions", () => {
  const v1 = ver("v1", "2020-01-01", [
    { num: "1", title: "Objeto", text: "Texto original del artículo uno." },
    { num: "2", title: "Vigencia", text: "Rige desde su publicación." },
  ]);
  const v2 = ver("v2", "2022-01-01", [
    { num: "1", title: "Objeto", text: "Texto modificado del artículo uno." },
    { num: "3", title: "Nuevo", text: "Artículo agregado." },
  ]);

  it("clasifica modificado / igual / agregado / derogado", () => {
    const d = diffVersions(v1, v2);
    const byNum = Object.fromEntries(d.map((a) => [a.num, a.type]));
    expect(byNum["1"]).toBe("modificado"); // cambió el texto
    expect(byNum["3"]).toBe("agregado"); // está en v2, no en v1
    expect(byNum["2"]).toBe("derogado"); // estaba en v1, no en v2
  });

  it("un artículo sin cambios queda 'igual' y conserva el texto", () => {
    const a = ver("a", "2020-01-01", [{ num: "1", title: "T", text: "igual" }]);
    const b = ver("b", "2021-01-01", [{ num: "1", title: "T", text: "igual" }]);
    const d = diffVersions(a, b);
    expect(d[0].type).toBe("igual");
    expect(d[0].text).toBe("igual");
  });
});

describe("versionAtDate", () => {
  const norma = {
    versiones: [
      ver("v1", "2020-01-01", []),
      ver("v2", "2022-06-01", []),
      ver("v3", "2024-01-01", []),
    ],
  } as unknown as NormaDetalle;

  it("elige la última versión vigente a la fecha pedida", () => {
    expect(versionAtDate(norma, "2023-01-01")?.id).toBe("v2");
    expect(versionAtDate(norma, "2024-06-01")?.id).toBe("v3");
  });

  it("devuelve null si la fecha es anterior a toda versión", () => {
    expect(versionAtDate(norma, "2019-01-01")).toBeNull();
  });

  it("incluye la versión cuyo date es exactamente la fecha (<=)", () => {
    expect(versionAtDate(norma, "2022-06-01")?.id).toBe("v2");
  });
});
