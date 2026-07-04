/**
 * Tests de la fusión RRF (ranking.ts) que sostiene la paginación real de
 * la búsqueda de artículos. Puro: no toca DB ni HTTP.
 */
import { describe, it, expect } from "vitest";
import { fusionarRRF, totalCoincidencias } from "../ranking";

const OPTS = { k: 60, pesoSemantica: 0.5 };

describe("fusionarRRF", () => {
  it("devuelve la lista completa (unión), sin truncar a un tope", () => {
    const fts = [1, 2, 3, 4, 5];
    const sem = [6, 7, 8];
    const { ordenados } = fusionarRRF(fts, sem, OPTS);
    expect(new Set(ordenados)).toEqual(new Set([1, 2, 3, 4, 5, 6, 7, 8]));
    expect(ordenados).toHaveLength(8); // toda página es alcanzable
  });

  it("respeta el orden FTS cuando no hay solapamiento ni semántica fuerte", () => {
    const { ordenados } = fusionarRRF([10, 20, 30], [], OPTS);
    expect(ordenados).toEqual([10, 20, 30]);
  });

  it("un id en ambas ramas suma score y queda primero", () => {
    // 99 está al tope de FTS y también en semántica → debe ganar.
    const { ordenados, origen } = fusionarRRF([99, 1, 2], [99, 3], OPTS);
    expect(ordenados[0]).toBe(99);
    expect(origen.get(99)).toBe("ambos");
  });

  it("marca el origen de cada id", () => {
    const { origen } = fusionarRRF([1, 2], [2, 3], OPTS);
    expect(origen.get(1)).toBe("fts");
    expect(origen.get(2)).toBe("ambos");
    expect(origen.get(3)).toBe("semantica");
  });

  it("la rama semántica pesa menos: un hit solo-semántico no supera a uno FTS de igual posición", () => {
    // pos 0 en cada rama: FTS aporta 1/(k+1), semántica 0.5/(k+1).
    const { ordenados } = fusionarRRF([1], [2], OPTS);
    expect(ordenados).toEqual([1, 2]);
  });

  it("maneja ramas vacías", () => {
    expect(fusionarRRF([], [], OPTS).ordenados).toEqual([]);
    expect(fusionarRRF([], [5, 6], OPTS).ordenados).toEqual([5, 6]);
  });
});

describe("totalCoincidencias", () => {
  it("suma el conteo FTS y los hits solo-semánticos", () => {
    expect(totalCoincidencias(3000, 4)).toBe(3004);
  });

  it("nunca es menor que el conteo FTS", () => {
    expect(totalCoincidencias(12, 0)).toBe(12);
  });
});
