/**
 * Tests de la fusión RRF (ranking.ts) que sostiene la paginación real de
 * la búsqueda de artículos. Puro: no toca DB ni HTTP.
 */
import { describe, it, expect } from "vitest";
import { fusionarRRF, totalCoincidencias, factorBoost } from "../api/buscar/ranking";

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

  it("un id penalizado (norma derogada) cae por debajo de los no penalizados comparables", () => {
    // 1 encabeza la rama FTS pero está derogado: con factor 0.5 su score
    // 1/61 pasa a 0.5/61 < 1/62 (el de la posición 2) → cae al fondo.
    const { ordenados } = fusionarRRF([1, 2, 3], [], {
      ...OPTS,
      penalizados: new Map([[1, 0.5]]),
    });
    expect(ordenados).toEqual([2, 3, 1]);
  });

  it("la penalización hunde pero no elimina", () => {
    const { ordenados } = fusionarRRF([1, 2], [3], {
      ...OPTS,
      penalizados: new Map([[1, 0.5], [3, 0.5]]),
    });
    expect(new Set(ordenados)).toEqual(new Set([1, 2, 3]));
  });

  it("sin map de penalizados (o factor 1) el orden queda intacto", () => {
    expect(fusionarRRF([1, 2, 3], [], OPTS).ordenados).toEqual([1, 2, 3]);
    expect(
      fusionarRRF([1, 2, 3], [], { ...OPTS, penalizados: new Map([[1, 1]]) }).ordenados
    ).toEqual([1, 2, 3]);
  });

  it("penaliza también la contribución sumada de un id en ambas ramas", () => {
    // 9 está al tope de ambas ramas (score 1.5/61); penalizado 0.5 queda
    // 0.75/61 < 1/62 del FTS puro en posición 2 → pierde el primer puesto.
    const { ordenados } = fusionarRRF([9, 1], [9], {
      ...OPTS,
      penalizados: new Map([[9, 0.5]]),
    });
    expect(ordenados[0]).toBe(1);
  });

  it("dos penalizaciones sobre el mismo id se combinan MULTIPLICANDO — responsabilidad del llamador, no de fusionarRRF: acá solo se pasa el factor ya combinado (0.5 * 0.8 = 0.4)", () => {
    // 1 encabeza FTS (score 1/61); con factor combinado 0.4 queda 0.4/61,
    // muy por debajo de 2 (1/62) y 3 (1/63) → cae al fondo.
    const { ordenados } = fusionarRRF([1, 2, 3], [], {
      ...OPTS,
      penalizados: new Map([[1, 0.5 * 0.8]]),
    });
    expect(ordenados).toEqual([2, 3, 1]);
  });
});

describe("fusionarRRF — promovidos (boost por feedback)", () => {
  it("un id promovido sube por encima de uno mejor rankeado en FTS", () => {
    // 2 está en la posición 1 de FTS (score 1/61), 1 en la 0 (score 1/60).
    // Con factor 1.5 sobre 2: 1.5/61 > 1/60? 1.5/61=0.0246, 1/60=0.0167 → sube.
    const { ordenados } = fusionarRRF([1, 2, 3], [], {
      ...OPTS,
      promovidos: new Map([[2, 1.5]]),
    });
    expect(ordenados[0]).toBe(2);
  });

  it("respeta el techo: factores enormes no rompen el orden más allá de lo esperado", () => {
    const { ordenados: base } = fusionarRRF([1, 2], [], OPTS);
    const { ordenados: boosteado } = fusionarRRF([1, 2], [], {
      ...OPTS,
      promovidos: new Map([[2, 1.5]]), // factor máximo real (1 + 0.5)
    });
    expect(base).toEqual([1, 2]);
    expect(boosteado).toEqual([2, 1]);
  });

  it("factor <= 1 no promueve nada", () => {
    const { ordenados } = fusionarRRF([1, 2, 3], [], {
      ...OPTS,
      promovidos: new Map([[2, 1]]),
    });
    expect(ordenados).toEqual([1, 2, 3]);
  });

  it("interactúa con penalizados: un id penalizado Y promovido aplica ambos factores", () => {
    // 1 está penalizado (0.5x) y promovido (1.5x): score neto *0.75, cae debajo de 2.
    const { ordenados } = fusionarRRF([1, 2, 3], [], {
      ...OPTS,
      penalizados: new Map([[1, 0.5]]),
      promovidos: new Map([[1, 1.5]]),
    });
    expect(ordenados[0]).toBe(2);
  });

  it("promovido que no aparece en ninguna rama no se agrega a la lista", () => {
    const { ordenados } = fusionarRRF([1, 2], [], {
      ...OPTS,
      promovidos: new Map([[999, 2]]),
    });
    expect(ordenados).toEqual([1, 2]);
  });

  it("sin promovidos el orden queda intacto", () => {
    expect(fusionarRRF([1, 2, 3], [], OPTS).ordenados).toEqual([1, 2, 3]);
  });
});

describe("factorBoost", () => {
  // Fija la calibración de FACTOR_BOOST_MAX/ESCALA (server.ts): el techo
  // anti-dominación (×1.5) y la escala pensada para poco tráfico, donde un
  // solo voto aprobado ya debe mover el ranking de forma visible.

  it("0 votos → sin boost (factor 1 exacto)", () => {
    expect(factorBoost(0)).toBe(1);
  });

  it("1 voto → ≈1.2426 (un solo voto aprobado ya mueve el ranking visiblemente)", () => {
    expect(factorBoost(1)).toBeCloseTo(1.2426, 3);
  });

  it("3 votos → ≈1.485 (todavía no llegó al techo)", () => {
    expect(factorBoost(3)).toBeCloseTo(1.485, 3);
  });

  it("4 votos → 1.5 exacto (el techo ya capea: log(5)*0.35 ≈ 0.563 > 0.5)", () => {
    expect(factorBoost(4)).toBe(1.5);
  });

  it("100 votos → 1.5 (el techo aguanta aunque el tráfico sea enorme)", () => {
    expect(factorBoost(100)).toBe(1.5);
  });

  it("es no-decreciente entre 0 y 10 votos", () => {
    let anterior = -Infinity;
    for (let v = 0; v <= 10; v++) {
      const actual = factorBoost(v);
      expect(actual).toBeGreaterThanOrEqual(anterior);
      anterior = actual;
    }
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
