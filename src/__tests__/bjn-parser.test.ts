/**
 * Tests de los parsers puros de la Base de Jurisprudencia Nacional
 * (bjn-parser.ts). Usa fixtures reales (XML de grilla AJAX + HTML de
 * ficha) capturados en fixtures/bjn/ — no toca la red ni la DB.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { join } from "path";
import {
  parsearGrilla,
  parsearFicha,
  normalizarNumero,
  fechaAIso,
  construirFuenteId,
} from "../ingesta/sentencias/bjn-parser";
import {
  periodoDe,
  ultimoDiaDelMes,
  debeSaltearPeriodo,
  debeAbortarPorErrores,
} from "../ingesta/sentencias/bjn-core";

const FIXTURES = join(__dirname, "fixtures/bjn");
const leerFixture = (nombre: string) => readFileSync(join(FIXTURES, nombre), "utf-8");

const GRILLA_ANIO_2020 = leerFixture("grilla-anio-2020.xml");
const GRILLA_ENERO_2020 = leerFixture("grilla-enero-2020.xml");
const FICHA_321_2011 = leerFixture("ficha-321-2011.html");

describe("parsearGrilla", () => {
  it("parsea la grilla de un año completo (3888 resultados, 10 filas por página)", () => {
    const r = parsearGrilla(GRILLA_ANIO_2020);
    expect(r.total).toBe(3888);
    expect(r.cid).toBe("21102");
    expect(r.filas).toHaveLength(10);
  });

  it("la primera fila trae fecha/tipo/número/sede/procedimiento correctos", () => {
    const r = parsearGrilla(GRILLA_ANIO_2020);
    expect(r.filas[0]).toEqual({
      indice: 0,
      fecha: "16/01/2020",
      tipo: "DEFINITIVA",
      numero: "1/2020",
      sede: "Tribunal Apelaciones Civil 7ºTº",
      procedimiento: "PROCESO DE AMPARO",
    });
  });

  it("parsea una grilla chica (3 resultados, 3 filas)", () => {
    const r = parsearGrilla(GRILLA_ENERO_2020);
    expect(r.total).toBe(3);
    expect(r.cid).toBe("21094");
    expect(r.filas).toHaveLength(3);
  });

  it("un string vacío devuelve total 0, cid null y sin filas", () => {
    expect(parsearGrilla("")).toEqual({ total: 0, cid: null, filas: [] });
  });

  it("un HTML sin resultados devuelve total 0, cid null y sin filas", () => {
    const html = "<html><body>0 resultado/s</body></html>";
    expect(parsearGrilla(html)).toEqual({ total: 0, cid: null, filas: [] });
  });
});

describe("parsearFicha", () => {
  it("parsea todos los campos de metadata de la ficha", () => {
    const f = parsearFicha(FICHA_321_2011);
    expect(f).not.toBeNull();
    expect(f!.numero).toBe("321/2011");
    expect(f!.sede).toBe("Tribunal Apelaciones Civil 3ºTº");
    expect(f!.importancia).toBe("BAJA");
    expect(f!.tipo).toBe("INTERLOCUTORIA");
    expect(f!.fecha).toBe("12/10/2011");
    expect(f!.iue).toBe("343-158/2010");
    expect(f!.procedimiento).toBe("PROCESO VOLUNTARIO");
  });

  it("parsea firmantes y redactores", () => {
    const f = parsearFicha(FICHA_321_2011)!;
    expect(f.firmantes).toHaveLength(3);
    expect(f.firmantes[0]).toBe("Dr. Julio César CHALAR VECCHIO");
    expect(f.redactores).toHaveLength(1);
  });

  it("parsea el descriptor jerárquico del tesauro", () => {
    const f = parsearFicha(FICHA_321_2011)!;
    expect(f.descriptores.length).toBeGreaterThan(0);
    expect(f.descriptores[0].startsWith("DERECHO PROCESAL->OBLACION")).toBe(true);
  });

  it("parsea el resumen y el texto completo de la sentencia", () => {
    const f = parsearFicha(FICHA_321_2011)!;
    expect(f.resumen.length).toBeGreaterThan(0);
    expect(f.resumen.startsWith("Confirma")).toBe(true);
    expect(f.texto.length).toBeGreaterThan(2000);
    expect(f.texto).toContain("SENTENCIA Nº321/11i");
  });

  it("HTML sin metadata ni texto de sentencia devuelve null", () => {
    expect(parsearFicha("<html><body>nada</body></html>")).toBeNull();
  });
});

describe("normalizarNumero", () => {
  it("formato simple 'numero/año'", () => {
    expect(normalizarNumero("67/2018")).toEqual({ numero: "67", anio: 2018, prefijo: "" });
  });

  it("prefijo 'i' de interlocutorias (numeración vieja)", () => {
    expect(normalizarNumero("i147/2009")).toEqual({ numero: "147", anio: 2009, prefijo: "i" });
  });

  it("formato sede-numero con ceros a la izquierda", () => {
    expect(normalizarNumero("0006-000068/2013")).toEqual({ numero: "6-68", anio: 2013, prefijo: "" });
  });

  it("prefijo alfabético (SEF)", () => {
    const r = normalizarNumero("SEF-11/2020");
    expect(r.prefijo).toBe("SEF");
    expect(r.anio).toBe(2020);
  });

  it("string sin el formato esperado devuelve el crudo tal cual, sin año", () => {
    expect(normalizarNumero("garbage")).toEqual({ numero: "garbage", anio: null, prefijo: "" });
  });

  it("formato sede-numero con prefijo alfabético y ceros a la izquierda ('SEF-0011-000123/2020')", () => {
    expect(normalizarNumero("SEF-0011-000123/2020")).toEqual({ numero: "11-123", anio: 2020, prefijo: "SEF" });
  });
});

describe("fechaAIso", () => {
  it("convierte dd/MM/yyyy a yyyy-MM-dd", () => {
    expect(fechaAIso("12/10/2011")).toBe("2011-10-12");
  });

  it("devuelve null si no matchea el formato", () => {
    expect(fechaAIso("garbage")).toBeNull();
  });

  it("devuelve null para un string vacío", () => {
    expect(fechaAIso("")).toBeNull();
  });
});

describe("construirFuenteId", () => {
  it("arma el fuente_id de la ficha 321/2011 (interlocutoria)", () => {
    const f = parsearFicha(FICHA_321_2011)!;
    expect(construirFuenteId(f)).toBe("bjn-tribunal-apelaciones-civil-3t-321-2011-int");
  });

  it("una sentencia DEFINITIVA no lleva el sufijo '-int'", () => {
    const id = construirFuenteId({
      sede: "Tribunal Apelaciones Civil 7ºTº",
      numero: "1/2020",
      tipo: "DEFINITIVA",
      fecha: "16/01/2020",
    });
    expect(id.endsWith("-int")).toBe(false);
    expect(id).toBe("bjn-tribunal-apelaciones-civil-7t-1-2020");
  });

  it("el slug de la sede no tiene acentos, ordinales ni caracteres raros", () => {
    const id = construirFuenteId({
      sede: "Tribunal Apelaciones Civil 3ºTº",
      numero: "321/2011",
      tipo: "INTERLOCUTORIA",
      fecha: "12/10/2011",
    });
    expect(id).toMatch(/^[a-z0-9-]+$/);
  });

  it("misma sede y mismo número, una DEFINITIVA y otra INTERLOCUTORIA, generan fuente_ids distintos", () => {
    const base = { sede: "Tribunal Apelaciones Civil 1ºTº", numero: "50/2015", fecha: "01/01/2015" };
    const idDefinitiva = construirFuenteId({ ...base, tipo: "DEFINITIVA" });
    const idInterlocutoria = construirFuenteId({ ...base, tipo: "INTERLOCUTORIA" });
    expect(idDefinitiva).not.toBe(idInterlocutoria);
    expect(idInterlocutoria).toBe(`${idDefinitiva}-int`);
  });

  it("un número con prefijo 'i' (interlocutorias de numeración vieja) conserva el prefijo en el id", () => {
    const id = construirFuenteId({
      sede: "Tribunal Apelaciones Civil 1ºTº",
      numero: "i147/2009",
      tipo: "DEFINITIVA",
      fecha: "01/01/2009",
    });
    expect(id).toBe("bjn-tribunal-apelaciones-civil-1t-i-147-2009");
  });
});

describe("periodoDe", () => {
  it("combina año y mes en un entero yyyyMM", () => {
    expect(periodoDe(2020, 6)).toBe(202006);
  });
});

describe("ultimoDiaDelMes", () => {
  it("febrero bisiesto tiene 29 días", () => {
    expect(ultimoDiaDelMes(2020, 2)).toBe(29);
  });

  it("febrero no bisiesto tiene 28 días", () => {
    expect(ultimoDiaDelMes(2021, 2)).toBe(28);
  });

  it("diciembre tiene 31 días", () => {
    expect(ultimoDiaDelMes(2020, 12)).toBe(31);
  });
});

describe("debeSaltearPeriodo", () => {
  const periodoActual = 202007;
  const periodoAnterior = 202006;

  it("un período viejo ya completado se saltea", () => {
    const completados = new Set([202001]);
    expect(debeSaltearPeriodo(202001, periodoActual, periodoAnterior, completados)).toBe(true);
  });

  it("el período actual nunca se saltea, aunque esté marcado completado", () => {
    const completados = new Set([periodoActual]);
    expect(debeSaltearPeriodo(periodoActual, periodoActual, periodoAnterior, completados)).toBe(false);
  });

  it("el período anterior nunca se saltea, aunque esté marcado completado", () => {
    const completados = new Set([periodoAnterior]);
    expect(debeSaltearPeriodo(periodoAnterior, periodoActual, periodoAnterior, completados)).toBe(false);
  });

  it("un período no completado nunca se saltea", () => {
    const completados = new Set<number>();
    expect(debeSaltearPeriodo(202001, periodoActual, periodoAnterior, completados)).toBe(false);
  });
});

describe("debeAbortarPorErrores", () => {
  it("por debajo del máximo no aborta", () => {
    expect(debeAbortarPorErrores(4, 5)).toBe(false);
  });

  it("justo en el máximo aborta", () => {
    expect(debeAbortarPorErrores(5, 5)).toBe(true);
  });

  it("por encima del máximo aborta", () => {
    expect(debeAbortarPorErrores(6, 5)).toBe(true);
  });

  it("cero errores consecutivos no aborta", () => {
    expect(debeAbortarPorErrores(0, 5)).toBe(false);
  });
});
