/**
 * golden.ts
 * ──────────────────────────────────────────────────────────
 * Set semilla de queries de evaluación del ranking de
 * /api/buscar/leyes, escrito a mano a partir de los informes de
 * búsquedas reales. Cada entrada es una búsqueda conceptual y el
 * `fuente_id` de la ley que debería entrar al top-K.
 *
 * La lista crece con el tiempo: la rutina de análisis del plan N4
 * (docs/plan-n4-calidad-busqueda.md) propondrá nuevas entradas a
 * medida que se detecten casos donde la norma central queda
 * enterrada bajo resultados menos relevantes.
 * ──────────────────────────────────────────────────────────
 */

export type GoldenEntry = {
  /** La búsqueda tal cual la escribiría un usuario. */
  q: string;
  /** fuente_id (formato `parlamento-ley-<n>`) que debería aparecer en el top-K. */
  esperado: string;
  /** Opcional: por qué / origen del caso. */
  nota?: string;
};

export const GOLDEN: GoldenEntry[] = [
  {
    q: "alquiler inquilino paga",
    esperado: "parlamento-ley-19889",
    nota: "LUC — queda enterrada bajo normas viejas que mencionan alquiler (caso del informe)",
  },
  {
    q: "código de educación",
    esperado: "parlamento-ley-18437",
    nota: "Ley General de Educación",
  },
  {
    q: "convención discapacidad",
    esperado: "parlamento-ley-18418",
    nota: "Convención sobre los Derechos de las Personas con Discapacidad",
  },
  {
    q: "eutanasia",
    esperado: "parlamento-ley-20431",
  },
  {
    q: "inclusión financiera",
    esperado: "parlamento-ley-19210",
  },
  {
    q: "violencia de género",
    esperado: "parlamento-ley-19580",
  },
];
