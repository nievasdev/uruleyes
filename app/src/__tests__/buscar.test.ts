/**
 * Tests de los adaptadores hit→Norma del cliente de búsqueda (data/buscar.ts).
 * Puros: mapean las respuestas del backend al shape que consumen las cards.
 */
import { describe, it, expect } from "vitest";
import { hitANorma, articuloHitANorma, detalleANorma } from "../data/buscar";
import type {
  BusquedaLeyHit,
  BusquedaArticuloHit,
  LeyDetalleResponse,
} from "../data/buscar";

const leyHit: BusquedaLeyHit = {
  fuente_id: "parlamento-ley-19889",
  numero_ley: 19889,
  tipo_norma: "ley",
  anio_norma: null,
  titulo: "Ley de Urgente Consideración",
  resumen: "Resumen en lenguaje claro.",
  temas: ["administrativo", "penal"],
  fecha_promulgacion: "2020-07-09",
  fecha_publicacion: "2020-07-10",
  acceso: "completo",
  rank: 0.5,
  fragmento: "texto con <b>urgente</b> resaltado",
};

describe("hitANorma", () => {
  it("usa el resumen de Gemini cuando existe (sin marcas <b>)", () => {
    const n = hitANorma(leyHit);
    expect(n.resumen).toBe("Resumen en lenguaje claro.");
    expect(n.fragmento).toBeUndefined();
  });

  it("cae al fragmento resaltado (limpio de <b>) si no hay resumen", () => {
    const n = hitANorma({ ...leyHit, resumen: null });
    expect(n.resumen).not.toContain("<b>");
    expect(n.fragmento).toBe("texto con <b>urgente</b> resaltado");
  });

  it("arma la URL de IMPO con el año de promulgación", () => {
    const n = hitANorma(leyHit);
    expect(n.fuenteUrl).toBe("https://www.impo.com.uy/bases/leyes/19889-2020");
  });

  it("cae a la home de IMPO cuando no hay fecha", () => {
    const n = hitANorma({ ...leyHit, fecha_promulgacion: null });
    expect(n.fuenteUrl).toBe("https://www.impo.com.uy/");
  });

  it("capitaliza la primera rama como área", () => {
    expect(hitANorma(leyHit).area).toBe("Administrativo");
    expect(hitANorma({ ...leyHit, temas: null }).area).toBe("Ley nacional");
  });

  it("arma número, link y título de IMPO para decretos (numeración por año)", () => {
    const decretoHit: BusquedaLeyHit = {
      ...leyHit,
      fuente_id: "impo-decreto-7-2025",
      numero_ley: 7,
      tipo_norma: "decreto",
      anio_norma: 2025,
      titulo: "",
      resumen: null,
      fragmento: null,
    };
    const n = hitANorma(decretoHit);
    expect(n.tipo).toBe("Decreto");
    expect(n.numero).toBe("N° 7/25");
    expect(n.organo).toBe("Poder Ejecutivo");
    expect(n.titulo).toBe("Decreto 7/2025");
    expect(n.fuenteUrl).toBe("https://www.impo.com.uy/bases/decretos/7-2025");
  });
});

const artHit: BusquedaArticuloHit = {
  id: 42,
  fuente_id: "parlamento-ley-19889",
  ordinal: 1,
  numero: "1",
  texto: "El presente artículo regula algo importante.",
  notas: null,
  numero_ley: 19889,
  tipo_norma: "ley",
  anio_norma: null,
  titulo: "Ley de Urgente Consideración",
  fecha_promulgacion: "2020-07-09",
  rank: 0.5,
  fragmento: "regula <b>algo</b> importante",
  origen: "fts",
};

describe("articuloHitANorma", () => {
  it("genera un id con ancla al artículo", () => {
    const n = articuloHitANorma(artHit);
    expect(n.id).toContain("parlamento-ley-19889#art-art-");
  });

  it("marca el área según el origen del hit", () => {
    expect(articuloHitANorma(artHit).area).toBe("Artículo de ley");
    expect(articuloHitANorma({ ...artHit, origen: "semantica" }).area).toBe(
      "Relacionado por significado",
    );
  });

  it("conserva el fragmento resaltado pero limpia el resumen", () => {
    const n = articuloHitANorma(artHit);
    expect(n.fragmento).toContain("<b>");
    expect(n.resumen).not.toContain("<b>");
  });
});

const detalle: LeyDetalleResponse = {
  id: 1,
  fuente_id: "parlamento-ley-19889",
  numero_ley: 19889,
  tipo_norma: "ley",
  anio_norma: null,
  titulo: "Ley de Urgente Consideración",
  resumen: "Resumen claro.",
  temas: ["administrativo"],
  fecha_promulgacion: "2020-07-09",
  fecha_publicacion: "2020-07-10",
  firmantes: "LACALLE POU",
  acceso: "completo",
  texto_completo: "Artículo 1\n(Objeto).- Regula algo.",
  fecha_normalizacion: "2026-01-01T00:00:00.000Z",
  articulos: [
    { ordinal: 1, numero: "1", texto: "(Objeto).- Regula algo.", notas: null },
    { ordinal: 2, numero: "2", texto: "Texto sin título de artículo.", notas: "Una nota." },
  ],
};

describe("detalleANorma", () => {
  it("mapea los artículos y separa el título entre paréntesis", () => {
    const n = detalleANorma(detalle);
    expect(n.versiones).toHaveLength(1);
    const arts = n.versiones[0].articles;
    expect(arts[0].title).toBe("Objeto");
    expect(arts[0].text).toBe("Regula algo.");
  });

  it("anexa las notas al cuerpo del artículo", () => {
    const arts = detalleANorma(detalle).versiones[0].articles;
    expect(arts[1].text).toContain("Una nota.");
  });

  it("usa el título o cae a 'Ley N'", () => {
    expect(detalleANorma(detalle).titulo).toBe("Ley de Urgente Consideración");
    expect(detalleANorma({ ...detalle, titulo: null }).titulo).toBe("Ley 19889");
  });
});
