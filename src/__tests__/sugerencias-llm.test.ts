/**
 * Tests de la capa generativa (sugerencias-llm.ts) con Ollama y DB simulados.
 *
 * Lo que se prueba acá es la DEFENSA, no la generación: que una reescritura
 * alucinada (con un número de ley inventado) y una que no machea nada en el
 * corpus mueran antes de proponerse, y que lo que sí pasa quede en estado
 * 'pendiente' — nunca directo a producción.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

// sugerencias-llm.ts importa db.ts (vía sugerencias.ts y su propio contador),
// que exige DATABASE_URL al cargar el módulo.
vi.mock("../comun/db", () => ({ pool: {} }));

const proponer = vi.fn(async (_p: unknown) => "insertada" as const);
vi.mock("../ingesta/sugerencias", () => ({ proponerSugerencia: (p: unknown) => proponer(p as never) }));

import { generarSugerenciasLlm } from "../ingesta/sugerencias-llm";
import type { Par, PropuestaFallida } from "../ingesta/sugerencias-core";

const FALLIDA: PropuestaFallida = {
  qNormalizada: "echar empleado",
  qEjemplo: "puedo echar a un empleado",
  veces: 4,
  personas: 3,
  sinResultados: 2,
};

const EJEMPLOS: Par[] = [];

/** Contador que dice que todo machea (aísla el filtro que se está probando). */
const hayResultados = async () => 42;

beforeEach(() => {
  proponer.mockClear();
});

describe("generarSugerenciasLlm", () => {
  it("propone la reescritura válida, en estado pendiente y con origen llm", async () => {
    const res = await generarSugerenciasLlm([FALLIDA], EJEMPLOS, {
      pedir: async () => ["notoria mala conducta"],
      contar: hayResultados,
    });

    expect(res.propuestas).toBe(1);
    expect(proponer).toHaveBeenCalledTimes(1);
    const propuesta = proponer.mock.calls[0][0] as unknown as Record<string, unknown>;
    expect(propuesta.sugerencia).toBe("notoria mala conducta");
    expect(propuesta.origen).toBe("llm");
    // No hay ningún campo de estado: la tabla lo pone en 'pendiente' por
    // default y este camino no puede saltearlo.
    expect(propuesta).not.toHaveProperty("estado");
  });

  it("descarta la reescritura con un número de ley alucinado", async () => {
    const res = await generarSugerenciasLlm([FALLIDA], EJEMPLOS, {
      pedir: async () => ["despido segun ley 19889"],
      contar: hayResultados,
    });

    expect(res.propuestas).toBe(0);
    expect(res.descartadas.con_numeros).toBe(1);
    expect(proponer).not.toHaveBeenCalled();
  });

  it("descarta la reescritura que no machea nada en el corpus", async () => {
    const res = await generarSugerenciasLlm([FALLIDA], EJEMPLOS, {
      pedir: async () => ["jurisprudencia intergaláctica"],
      contar: async () => 0,
    });

    expect(res.propuestas).toBe(0);
    expect(res.descartadas.sin_resultados).toBe(1);
    expect(proponer).not.toHaveBeenCalled();
  });

  it("prueba las candidatas en orden y se queda con la primera que valida", async () => {
    const res = await generarSugerenciasLlm([FALLIDA], EJEMPLOS, {
      // La primera tiene número (muere en el filtro puro), la segunda no
      // machea, la tercera sirve.
      pedir: async () => ["ley 19889", "termino inexistente", "notoria mala conducta"],
      contar: async (q: string) => (q === "notoria mala conducta" ? 12 : 0),
    });

    expect(res.propuestas).toBe(1);
    expect(res.descartadas.con_numeros).toBe(1);
    expect(res.descartadas.sin_resultados).toBe(1);
    expect((proponer.mock.calls[0][0] as unknown as Record<string, unknown>).sugerencia).toBe(
      "notoria mala conducta"
    );
  });

  it("cuenta como sin_propuesta cuando el modelo no devuelve nada", async () => {
    const res = await generarSugerenciasLlm([FALLIDA], EJEMPLOS, {
      pedir: async () => [],
      contar: hayResultados,
    });

    expect(res.descartadas.sin_propuesta).toBe(1);
    expect(proponer).not.toHaveBeenCalled();
  });

  it("un fallo de Ollama no rompe la corrida: se saltea esa query y sigue", async () => {
    const otra: PropuestaFallida = { ...FALLIDA, qNormalizada: "otra", qEjemplo: "otra cosa" };
    const res = await generarSugerenciasLlm([FALLIDA, otra], EJEMPLOS, {
      pedir: async (q: string) => {
        if (q === FALLIDA.qEjemplo) throw new Error("connection refused");
        return ["notoria mala conducta"];
      },
      contar: hayResultados,
    });

    expect(res.propuestas).toBe(1);
  });

  it("en dry-run no escribe nada en la base", async () => {
    const res = await generarSugerenciasLlm([FALLIDA], EJEMPLOS, {
      pedir: async () => ["notoria mala conducta"],
      contar: hayResultados,
      dryRun: true,
    });

    expect(res.propuestas).toBe(1);
    expect(proponer).not.toHaveBeenCalled();
  });

  it("por default IGNORA las que trajeron resultados y solo nadie ancló (señal sucia)", async () => {
    const conResultados: PropuestaFallida = { ...FALLIDA, qNormalizada: "trajo", sinResultados: 0 };

    const res = await generarSugerenciasLlm([conResultados], EJEMPLOS, {
      pedir: async () => ["notoria mala conducta"],
      contar: hayResultados,
    });

    expect(res.consultadas).toBe(0);
    expect(proponer).not.toHaveBeenCalled();
  });

  it("con incluirSinAncla las procesa igual", async () => {
    const conResultados: PropuestaFallida = { ...FALLIDA, qNormalizada: "trajo", sinResultados: 0 };

    const res = await generarSugerenciasLlm([conResultados], EJEMPLOS, {
      pedir: async () => ["notoria mala conducta"],
      contar: hayResultados,
      incluirSinAncla: true,
    });

    expect(res.consultadas).toBe(1);
    expect(res.propuestas).toBe(1);
  });

  it("respeta el límite de queries por corrida", async () => {
    const muchas = Array.from({ length: 5 }, (_, i) => ({ ...FALLIDA, qNormalizada: `q${i}` }));
    const res = await generarSugerenciasLlm(muchas, EJEMPLOS, {
      pedir: async () => ["notoria mala conducta"],
      contar: hayResultados,
      limite: 2,
    });

    expect(res.consultadas).toBe(2);
    expect(proponer).toHaveBeenCalledTimes(2);
  });
});
