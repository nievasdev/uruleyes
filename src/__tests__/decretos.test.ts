/**
 * Tests de debeSaltearAño (decretos.ts): pura, sin DB ni red — decide si un
 * año 'completado' se saltea o se re-escanea. El año en curso (y el anterior
 * durante enero) nunca se saltea, porque sigue produciendo decretos nuevos.
 */
import { describe, it, expect, vi } from "vitest";

// decretos.ts importa el pool de db.ts, que exige DATABASE_URL al cargar el
// módulo; acá solo se testea lógica pura, sin DB.
vi.mock("../comun/db", () => ({ pool: {} }));

import { debeSaltearAño } from "../ingesta/decretos";

const ENERO = 0;
const JULIO = 6;

describe("debeSaltearAño", () => {
  it("no completado → nunca se saltea (sea cual sea el año)", () => {
    expect(debeSaltearAño(2020, 2026, JULIO, new Set())).toBe(false);
    expect(debeSaltearAño(2026, 2026, JULIO, new Set())).toBe(false);
  });

  it("año pasado completado → se saltea", () => {
    expect(debeSaltearAño(2020, 2026, JULIO, new Set([2020]))).toBe(true);
  });

  it("año EN CURSO completado → nunca se saltea", () => {
    expect(debeSaltearAño(2026, 2026, JULIO, new Set([2026]))).toBe(false);
    expect(debeSaltearAño(2026, 2026, ENERO, new Set([2026]))).toBe(false);
  });

  it("año anterior completado, en enero → no se saltea (decretos de diciembre con retraso)", () => {
    expect(debeSaltearAño(2025, 2026, ENERO, new Set([2025]))).toBe(false);
  });

  it("año anterior completado, fuera de enero → se saltea normalmente", () => {
    expect(debeSaltearAño(2025, 2026, JULIO, new Set([2025]))).toBe(true);
  });

  it("dos años atrás completado, en enero → se saltea (la excepción es solo para el año inmediato anterior)", () => {
    expect(debeSaltearAño(2024, 2026, ENERO, new Set([2024]))).toBe(true);
  });
});
