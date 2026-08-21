/**
 * Tests del núcleo puro de la minería de sugerencias. Sin DB y sin Ollama:
 * todo entra por parámetro (regla de pureza del suite unit, ver CLAUDE.md).
 */
import { describe, it, expect } from "vitest";
import {
  agruparPares,
  solapeConceptual,
  SOLAPE_MINIMO,
  extraerFallidas,
  extraerPares,
  sesionizar,
  validarCandidata,
  VENTANA_SESION_MS,
  type FilaLog,
} from "../ingesta/sugerencias-core";

/** Desactiva el filtro de solape: los tests de sesionizado prueban UNA cosa. */
const SIN_FILTRO_SOLAPE = 0;

const T0 = Date.parse("2026-08-01T10:00:00Z");
const MINUTO = 60_000;

function fila(ipHash: string, q: string, minuto: number, total: number | null = 10): FilaLog {
  return {
    ipHash,
    q,
    // Los tests usan la q cruda como normalizada: normalizarParaFeedback vive
    // en busqueda.ts (que importa DB indirectamente) y acá no hace falta —
    // lo que se prueba es el sesionizado, no la normalización.
    qNormalizada: q,
    ts: T0 + minuto * MINUTO,
    total,
  };
}

/** Predicado de ancla armado desde una lista de pares (ipHash, query). */
function anclasDe(...claves: [string, string][]) {
  const set = new Set(claves.map(([ip, q]) => `${ip} ${q}`));
  return (ip: string, q: string) => set.has(`${ip} ${q}`);
}

describe("sesionizar", () => {
  it("separa por ip_hash y ordena por tiempo aunque las filas vengan desordenadas", () => {
    const sesiones = sesionizar([fila("ana", "b", 2), fila("beto", "x", 1), fila("ana", "a", 1)]);

    expect(sesiones).toHaveLength(2);
    const ana = sesiones.find(s => s.ipHash === "ana");
    expect(ana?.pasos.map(p => p.q)).toEqual(["a", "b"]);
  });

  it("colapsa el fan-out de pestañas: la misma query en leyes/articulos/sentencias es UN paso", () => {
    // El frontend dispara los tres endpoints con la misma q casi al mismo
    // tiempo: son tres filas de busquedas_log y una sola búsqueda real.
    const sesiones = sesionizar([
      fila("ana", "despido", 0, 5),
      fila("ana", "despido", 0, 80),
      fila("ana", "despido", 0, 2),
    ]);

    expect(sesiones[0].pasos).toHaveLength(1);
    // El total del paso es el máximo: la pestaña que más trajo es la que vio.
    expect(sesiones[0].pasos[0].total).toBe(80);
  });

  it("NO colapsa una query repetida que no es consecutiva (A → B → A son tres pasos)", () => {
    // Volver a la primera query es señal de que la segunda no servía; fundir
    // las dos A perdería justo eso.
    const sesiones = sesionizar([fila("ana", "a", 0), fila("ana", "b", 1), fila("ana", "a", 2)]);

    expect(sesiones[0].pasos.map(p => p.q)).toEqual(["a", "b", "a"]);
  });

  it("corta en sesiones distintas cuando pasa más que la ventana de inactividad", () => {
    const minutosVentana = VENTANA_SESION_MS / MINUTO;
    const sesiones = sesionizar([
      fila("ana", "a", 0),
      fila("ana", "b", minutosVentana + 1),
    ]);

    expect(sesiones).toHaveLength(2);
  });

  it("mantiene una sola sesión si las búsquedas entran dentro de la ventana", () => {
    const sesiones = sesionizar([fila("ana", "a", 0), fila("ana", "b", 5)]);
    expect(sesiones).toHaveLength(1);
    expect(sesiones[0].pasos).toHaveLength(2);
  });
});

describe("extraerPares", () => {
  it("extrae el par cuando la primera falla y la última tiene ancla", () => {
    const sesiones = sesionizar([
      fila("ana", "echar a un empleado", 0, 340),
      fila("ana", "despido por faltas", 1, 89),
      fila("ana", "notoria mala conducta", 2, 12),
    ]);

    const pares = extraerPares(sesiones, anclasDe(["ana", "notoria mala conducta"]), SIN_FILTRO_SOLAPE);

    expect(pares).toHaveLength(1);
    expect(pares[0].qMal).toBe("echar a un empleado");
    expect(pares[0].qBien).toBe("notoria mala conducta");
    expect(pares[0].pasos).toBe(3);
  });

  it("NO extrae par si la primera búsqueda ya tenía ancla (no reformuló, buscó otra cosa)", () => {
    const sesiones = sesionizar([fila("ana", "arrendamiento", 0), fila("ana", "usucapion", 1)]);

    const pares = extraerPares(sesiones, anclasDe(["ana", "arrendamiento"], ["ana", "usucapion"]), SIN_FILTRO_SOLAPE);

    expect(pares).toEqual([]);
  });

  it("NO extrae par si ninguna búsqueda de la cadena ancló", () => {
    const sesiones = sesionizar([fila("ana", "a", 0), fila("ana", "b", 1)]);
    expect(extraerPares(sesiones, anclasDe(), SIN_FILTRO_SOLAPE)).toEqual([]);
  });

  it("NO extrae par de una sesión de una sola búsqueda", () => {
    const sesiones = sesionizar([fila("ana", "a", 0)]);
    expect(extraerPares(sesiones, anclasDe(["ana", "a"]), SIN_FILTRO_SOLAPE)).toEqual([]);
  });

  it("toma el ÚLTIMO paso con ancla como destino, no el primero", () => {
    const sesiones = sesionizar([
      fila("ana", "mal", 0),
      fila("ana", "tibia", 1),
      fila("ana", "buena", 2),
    ]);

    const pares = extraerPares(sesiones, anclasDe(["ana", "tibia"], ["ana", "buena"]), SIN_FILTRO_SOLAPE);

    expect(pares[0].qBien).toBe("buena");
  });

  it("ignora las queries de solo identificador (q_normalizada vacía)", () => {
    // normalizarParaFeedback devuelve "" para "ley 19.889": las sugerencias
    // no aplican a búsquedas por número (principio 3).
    const sesiones = sesionizar([
      { ipHash: "ana", q: "ley 19889", qNormalizada: "", ts: T0, total: 1 },
      { ipHash: "ana", q: "arrendamiento", qNormalizada: "arrendamiento", ts: T0 + MINUTO, total: 5 },
    ]);

    expect(extraerPares(sesiones, anclasDe(["ana", "arrendamiento"]), SIN_FILTRO_SOLAPE)).toEqual([]);
  });
});

describe("solapeConceptual y el filtro de tema", () => {
  // Todos los casos de acá son PARES REALES minados del log de producción
  // (25 días, 2026-08-15). El filtro existe porque la heurística de sesión no
  // distingue "reformuló lo mismo" de "después buscó otra cosa".
  it("da 1 cuando una consulta está contenida en la otra (la reformulación típica)", () => {
    expect(solapeConceptual("cambio firma", "cambio empresa firma")).toBe(1);
    expect(solapeConceptual("yogur", "acidez yogur")).toBe(1);
  });

  it("se desploma cuando cada lado tiene sus propios tokens (salto de tema)", () => {
    // "Resoluciones generales aduana 2026" → "Los funcionarios de aduana
    // pueden portar arma?": comparten "aduana" y nada más.
    expect(solapeConceptual("aduana generales resoluciones", "aduana arma funcionarios portar")).toBeLessThan(
      SOLAPE_MINIMO
    );
    // "Impacto del celular en el rendimiento académico" → "no pueden usar el
    // celular en clases de UTU".
    expect(solapeConceptual("academico celular impacto rendimiento", "celular clases utu")).toBeLessThan(
      SOLAPE_MINIMO
    );
  });

  it("da 0 sin tokens en común y no explota con una consulta vacía", () => {
    expect(solapeConceptual("licencia anual", "nocturnidad")).toBe(0);
    expect(solapeConceptual("", "nocturnidad")).toBe(0);
  });

  it("mide sobre el lado más corto, no Jaccard: los largos dispares no penalizan", () => {
    // "Ley que regula documentación para despacho de embarcaciones" →
    // "Despacho de embarcaciones" es un par bueno; Jaccard daría 0.5 y lo
    // tiraría, el cociente sobre el lado corto da 1.
    const a = "despacho documentacion embarcaciones regula";
    const b = "despacho embarcaciones";
    expect(solapeConceptual(a, b)).toBe(1);
  });

  it("acepta la variante morfológica que el umbral de contención total perdía", () => {
    // "Denunciar por acoso sexual sin pruebas" → "Denuncia acoso sexual no
    // pruebas": normalizarParaFeedback no hace stemming, así que "denunciar"
    // y "denuncia" son tokens distintos. Por esto el umbral es 0.67 y no 1.
    const solape = solapeConceptual("acoso denunciar pruebas sexual", "acoso denuncia pruebas sexual");
    expect(solape).toBeGreaterThanOrEqual(SOLAPE_MINIMO);
    expect(solape).toBeLessThan(1);
  });

  it("extraerPares descarta el salto de tema y conserva la reformulación", () => {
    const sesiones = sesionizar([
      // Salto de tema real del log: buscó una cosa, después otra.
      fila("ana", "nocturnidad", 0, 3),
      fila("ana", "licencia anual", 1, 40),
      // Reformulación real: precisó la misma consulta.
      fila("beto", "cambio firma", 0, 12),
      fila("beto", "cambio firma empresa", 1, 8),
    ]);

    const pares = extraerPares(sesiones, anclasDe(["ana", "licencia anual"], ["beto", "cambio firma empresa"]));

    expect(pares).toHaveLength(1);
    expect(pares[0].qMal).toBe("cambio firma");
  });

  it("si la sesión TERMINA en otro tema, toma el paso anclado anterior que sí corresponde", () => {
    const sesiones = sesionizar([
      fila("caro", "cambio firma", 0, 12),
      fila("caro", "cambio firma empresa", 1, 8),
      fila("caro", "nocturnidad", 2, 3),
    ]);

    const pares = extraerPares(
      sesiones,
      anclasDe(["caro", "cambio firma empresa"], ["caro", "nocturnidad"])
    );

    expect(pares).toHaveLength(1);
    expect(pares[0].qBien).toBe("cambio firma empresa");
  });
});

describe("agruparPares", () => {
  it("cuenta personas distintas, no repeticiones de la misma persona", () => {
    const sesiones = sesionizar([
      fila("ana", "mal", 0),
      fila("ana", "bien", 1),
      fila("ana", "mal", 100),
      fila("ana", "bien", 101),
      fila("beto", "mal", 0),
      fila("beto", "bien", 1),
    ]);

    const agrupadas = agruparPares(extraerPares(sesiones, anclasDe(["ana", "bien"], ["beto", "bien"]), SIN_FILTRO_SOLAPE));

    expect(agrupadas).toHaveLength(1);
    expect(agrupadas[0].veces).toBe(3);
    expect(agrupadas[0].personas).toBe(2);
  });

  it("con dos destinos distintos para la misma query mala, gana el de más personas", () => {
    const sesiones = sesionizar([
      fila("ana", "mal", 0),
      fila("ana", "destinoA", 1),
      fila("beto", "mal", 0),
      fila("beto", "destinoA", 1),
      fila("caro", "mal", 0),
      fila("caro", "destinoB", 1),
    ]);

    const agrupadas = agruparPares(
      extraerPares(sesiones, anclasDe(["ana", "destinoA"], ["beto", "destinoA"], ["caro", "destinoB"]), SIN_FILTRO_SOLAPE)
    );

    expect(agrupadas).toHaveLength(1);
    expect(agrupadas[0].sugerencia).toBe("destinoA");
    expect(agrupadas[0].personas).toBe(2);
  });

  it("descarta la query entera si dos destinos empatan (no hay criterio para elegir)", () => {
    const sesiones = sesionizar([
      fila("ana", "mal", 0),
      fila("ana", "destinoA", 1),
      fila("beto", "mal", 0),
      fila("beto", "destinoB", 1),
    ]);

    const agrupadas = agruparPares(
      extraerPares(sesiones, anclasDe(["ana", "destinoA"], ["beto", "destinoB"]), SIN_FILTRO_SOLAPE)
    );

    expect(agrupadas).toEqual([]);
  });
});

describe("extraerFallidas", () => {
  it("junta las queries sin ancla y cuenta cuántas veces dieron 0 resultados", () => {
    const sesiones = sesionizar([
      fila("ana", "consulta rara", 0, 0),
      fila("beto", "consulta rara", 0, 0),
      fila("caro", "consulta rara", 0, 15),
    ]);

    const fallidas = extraerFallidas(sesiones, anclasDe(), new Set());

    expect(fallidas).toHaveLength(1);
    expect(fallidas[0].personas).toBe(3);
    expect(fallidas[0].sinResultados).toBe(2);
  });

  it("excluye las que ya tienen par real (para esas no hace falta el modelo)", () => {
    const sesiones = sesionizar([fila("ana", "resuelta", 0, 0), fila("beto", "pendiente", 0, 0)]);

    const fallidas = extraerFallidas(sesiones, anclasDe(), new Set(["resuelta"]));

    expect(fallidas.map(f => f.qNormalizada)).toEqual(["pendiente"]);
  });

  it("excluye las queries que sí anclaron", () => {
    const sesiones = sesionizar([fila("ana", "funciono", 0, 5)]);
    expect(extraerFallidas(sesiones, anclasDe(["ana", "funciono"]), new Set())).toEqual([]);
  });
});

describe("validarCandidata", () => {
  // La normalización real vive en busqueda.ts; acá alcanza con una que
  // reproduzca lo esencial (minúsculas + orden de tokens indiferente).
  const normalizar = (q: string) =>
    [...new Set(q.toLowerCase().split(/\s+/).filter(Boolean))].sort().join(" ");

  it("acepta una reformulación conceptual normal", () => {
    const r = validarCandidata("notoria mala conducta", "echar empleado", normalizar);
    expect(r).toEqual({ ok: true, sugerencia: "notoria mala conducta" });
  });

  it("RECHAZA cualquier sugerencia con dígitos (principio 3: nada de números inventados)", () => {
    // Una ley alucinada ofrecida como "probá con" es el riesgo legal que el
    // principio 3 prohíbe; el filtro es total, no depende de verificarla.
    expect(validarCandidata("ley 19889 despido", "despido", normalizar)).toEqual({
      ok: false,
      motivo: "con_numeros",
    });
    expect(validarCandidata("articulo 26", "constitucion", normalizar)).toEqual({
      ok: false,
      motivo: "con_numeros",
    });
  });

  it("rechaza la sugerencia que normaliza igual que la query (no sugiere nada nuevo)", () => {
    expect(validarCandidata("despido indirecto", "despido indirecto", normalizar)).toEqual({
      ok: false,
      motivo: "igual_a_la_query",
    });
    // Y el orden distinto sigue siendo la misma consulta.
    expect(validarCandidata("indirecto despido", "despido indirecto", normalizar)).toEqual({
      ok: false,
      motivo: "igual_a_la_query",
    });
  });

  it("rechaza vacías, y normaliza los espacios de más", () => {
    expect(validarCandidata("   ", "algo", normalizar)).toEqual({ ok: false, motivo: "vacia" });
    expect(validarCandidata("  notoria   mala  ", "algo", normalizar)).toEqual({
      ok: true,
      sugerencia: "notoria mala",
    });
  });

  it("rechaza un párrafo: una sugerencia es una consulta, no una explicación", () => {
    const r = validarCandidata("a".repeat(200), "algo", normalizar);
    expect(r).toEqual({ ok: false, motivo: "larga" });
  });

  it("rechaza la que se queda sin texto conceptual al normalizar", () => {
    const vacia = () => "";
    expect(validarCandidata("las de la", "algo", vacia)).toEqual({
      ok: false,
      motivo: "sin_texto_conceptual",
    });
  });
});
