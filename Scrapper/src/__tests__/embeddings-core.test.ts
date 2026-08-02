/**
 * embeddings-core.test.ts
 * ──────────────────────────────────────────────────────────
 * Cubre el tope de batch de embeber() (MAX_BATCH, default 16): que se
 * respete el tamaño máximo por llamada al extractor, que el orden de
 * salida corresponda 1:1 al de entrada (procesarSentencia en
 * embeddings-sentencias.ts confía en ese orden vía slice/último elemento),
 * y los casos borde (array vacío, batch chico, prefijo/recorte).
 *
 * `@huggingface/transformers` se mockea completo — no se descarga ni
 * corre el modelo real. `extractorPromise` es un singleton a nivel de
 * módulo dentro de embeddings-core.ts, así que cada test resetea módulos
 * (`vi.resetModules()`) e importa dinámicamente para que el mock de la
 * llamada al pipeline aplique limpio y no arrastre estado entre tests.
 * ──────────────────────────────────────────────────────────
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

/** Extractor falso: un llamado por batch, un vector por texto recibido. */
function crearExtractorMock() {
  const llamadas: string[][] = [];
  const extractor = vi.fn(async (textos: string[]) => {
    llamadas.push(textos);
    return {
      // Vector que codifica el texto de entrada (length) para poder
      // verificar el orden real de la salida contra la entrada.
      tolist: () => textos.map(t => [t.length, ...Array(383).fill(0)]),
    };
  });
  return { extractor, llamadas };
}

describe("embeber", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.doUnmock("@huggingface/transformers");
  });

  it("no llama al extractor con un array vacío", async () => {
    const { extractor } = crearExtractorMock();
    vi.doMock("@huggingface/transformers", () => ({
      pipeline: vi.fn(async () => extractor),
      env: {},
    }));

    const { embeber } = await import("../embeddings-core.js");
    const resultado = await embeber([], "passage");

    expect(resultado).toEqual([]);
    expect(extractor).not.toHaveBeenCalled();
  });

  it("un batch chico (<= MAX_BATCH) hace una sola llamada", async () => {
    const { extractor, llamadas } = crearExtractorMock();
    vi.doMock("@huggingface/transformers", () => ({
      pipeline: vi.fn(async () => extractor),
      env: {},
    }));

    const { embeber, MAX_BATCH } = await import("../embeddings-core.js");
    const textos = Array.from({ length: MAX_BATCH }, (_, i) => `texto ${i}`);
    await embeber(textos, "passage");

    expect(llamadas.length).toBe(1);
    expect(llamadas[0].length).toBe(MAX_BATCH);
  });

  it("un batch mayor a MAX_BATCH se parte en varias llamadas, ninguna > MAX_BATCH", async () => {
    const { extractor, llamadas } = crearExtractorMock();
    vi.doMock("@huggingface/transformers", () => ({
      pipeline: vi.fn(async () => extractor),
      env: {},
    }));

    const { embeber, MAX_BATCH } = await import("../embeddings-core.js");
    const total = MAX_BATCH * 3 + 5; // no múltiplo exacto, cubre el resto
    const textos = Array.from({ length: total }, (_, i) => `texto ${i}`);
    await embeber(textos, "passage");

    expect(llamadas.length).toBeGreaterThan(1);
    for (const lote of llamadas) {
      expect(lote.length).toBeLessThanOrEqual(MAX_BATCH);
    }
    expect(llamadas.reduce((acc, l) => acc + l.length, 0)).toBe(total);
  });

  it("el orden de los vectores de salida corresponde 1:1 al de entrada", async () => {
    const { extractor } = crearExtractorMock();
    vi.doMock("@huggingface/transformers", () => ({
      pipeline: vi.fn(async () => extractor),
      env: {},
    }));

    const { embeber, MAX_BATCH, MAX_CHARS } = await import("../embeddings-core.js");
    const total = MAX_BATCH * 2 + 3;
    // Textos de longitud distinta y creciente: el largo esperado de cada
    // uno (tras prefijo + recorte) queda codificado en vectores[i][0].
    const textos = Array.from({ length: total }, (_, i) => "x".repeat(i + 1));

    const resultado = await embeber(textos, "passage");

    expect(resultado.length).toBe(total);
    textos.forEach((texto, i) => {
      const esperado = `passage: ${texto.slice(0, MAX_CHARS)}`.length;
      expect(resultado[i][0]).toBe(esperado);
    });
  });

  it("aplica el prefijo correcto y recorta a MAX_CHARS", async () => {
    const { extractor, llamadas } = crearExtractorMock();
    vi.doMock("@huggingface/transformers", () => ({
      pipeline: vi.fn(async () => extractor),
      env: {},
    }));

    const { embeber, MAX_CHARS } = await import("../embeddings-core.js");
    const textoLargo = "a".repeat(MAX_CHARS + 500);
    await embeber([textoLargo], "query");

    expect(llamadas[0][0]).toBe(`query: ${"a".repeat(MAX_CHARS)}`);
  });
});
