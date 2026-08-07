/**
 * Tests de partirEnChunks (chunking.ts) — función pura, sin DB.
 */
import { describe, it, expect } from "vitest";
import { partirEnChunks } from "../comun/chunking";

describe("partirEnChunks", () => {
  it('"" devuelve []', () => {
    expect(partirEnChunks("")).toEqual([]);
  });

  it("texto solo whitespace devuelve []", () => {
    expect(partirEnChunks("   \n\n   ")).toEqual([]);
  });

  it("texto corto devuelve un único chunk", () => {
    const texto = "Vistos y considerando: la parte actora promueve demanda.";
    const chunks = partirEnChunks(texto);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toContain("Vistos y considerando");
  });

  it("varios párrafos que exceden maxChars generan varios chunks, todos <= maxChars", () => {
    const parrafo = "Lorem ipsum dolor sit amet consectetur adipiscing elit. ".repeat(3); // ~350 chars
    const texto = Array.from({ length: 10 }, () => parrafo).join("\n");
    const maxChars = 500;
    const chunks = partirEnChunks(texto, maxChars);

    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(maxChars);
      expect(chunk.trim().length).toBeGreaterThan(0);
    }
  });

  it("ningún chunk queda vacío", () => {
    const texto = "Párrafo uno.\n\n\nPárrafo dos.\n\n   \nPárrafo tres.";
    const chunks = partirEnChunks(texto, 20);
    for (const chunk of chunks) {
      expect(chunk.trim().length).toBeGreaterThan(0);
    }
  });

  it("un párrafo único gigante se parte en varios chunks", () => {
    const oraciones = Array.from(
      { length: 60 },
      (_, i) => `Esta es la oración numero ${i} del considerando de la sentencia`
    );
    const parrafoGigante = oraciones.join(". ") + ".";
    const maxChars = 500;
    const chunks = partirEnChunks(parrafoGigante, maxChars);

    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(maxChars);
    }
  });

  it("una palabra/oración gigante sin puntos se corta duro por maxChars", () => {
    const textoGigante = "a".repeat(3000);
    const maxChars = 500;
    const chunks = partirEnChunks(textoGigante, maxChars);

    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(maxChars);
    }
    // sin pérdida de contenido
    expect(chunks.join("")).toHaveLength(3000);
  });

  it("un chunk final chico se fusiona con el anterior en vez de quedar solo", () => {
    const parrafoLargo = "X".repeat(1100);
    const parrafoChico = "Cola corta.";
    const texto = `${parrafoLargo}\n${parrafoChico}`;
    const chunks = partirEnChunks(texto, 1200);

    // El párrafo chico (11 chars) no debería sobrevivir como su propio chunk.
    expect(chunks.some(c => c.trim() === parrafoChico)).toBe(false);
    // Pero el contenido sigue estando, fusionado en el último chunk.
    expect(chunks[chunks.length - 1]).toContain(parrafoChico);
  });

  it("preserva todo el contenido (concatenado) permitiendo diferencias de whitespace", () => {
    const texto = [
      "Primer párrafo con algo de contenido relevante para el caso.",
      "Segundo párrafo, algo más largo, que también aporta contexto al fallo.",
      "Tercer párrafo final.",
    ].join("\n");
    const chunks = partirEnChunks(texto, 60);

    const normalizar = (s: string) => s.replace(/\s+/g, " ").trim();
    const original = normalizar(texto);
    const reconstruido = normalizar(chunks.join(" "));

    // Todas las palabras del original aparecen en la reconstrucción, en orden.
    const palabrasOriginal = original.split(" ");
    const palabrasReconstruido = reconstruido.split(" ");
    expect(palabrasReconstruido).toEqual(palabrasOriginal);
  });

  it("no genera chunks vacíos con separadores repetidos / raros", () => {
    const texto = "Uno\n\n\n\nDos\n \nTres\n\n";
    const chunks = partirEnChunks(texto, 1200);
    expect(chunks.length).toBeGreaterThan(0);
    for (const c of chunks) expect(c.trim().length).toBeGreaterThan(0);
  });

  it("si la cola chica no entra fusionada con el penúltimo chunk (casi lleno), queda como chunk propio y ningún chunk supera maxChars", () => {
    const maxChars = 1200;
    const parrafoCasiLleno = "Y".repeat(1150);
    const colaChica = "Z".repeat(100); // 1150 + 1 + 100 = 1251 > maxChars: no puede fusionarse
    const texto = `${parrafoCasiLleno}\n${colaChica}`;
    const chunks = partirEnChunks(texto, maxChars);

    expect(chunks).toHaveLength(2);
    expect(chunks[1].trim()).toBe(colaChica);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(maxChars);
  });

  it("un chunk chico intermedio (no el último) no se fusiona con sus vecinos", () => {
    const maxChars = 1200;
    const grande1 = "A".repeat(1150);
    const chico = "B".repeat(50);
    const grande2 = "C".repeat(1150);
    const texto = `${grande1}\n${chico}\n${grande2}`;
    const chunks = partirEnChunks(texto, maxChars);

    expect(chunks).toHaveLength(3);
    expect(chunks[1].trim()).toBe(chico);
  });
});
