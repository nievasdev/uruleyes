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
 *
 * Tanda 2026-08-06: 8 entradas nuevas salidas de un análisis de 25
 * búsquedas reales del log (últimos 120 días, ordenadas por usuarios
 * distintos). Las candidatas que pedían criterio jurídico (no una
 * norma objetivamente identificable por el título) quedaron afuera
 * a propósito: elegir mal una entrada del golden es peor que no
 * tenerla, porque después se optimiza el ranking contra un objetivo
 * equivocado.
 * ──────────────────────────────────────────────────────────
 */

export type GoldenEntry = {
  /** La búsqueda tal cual la escribiría un usuario. */
  q: string;
  /** fuente_id que debería aparecer en el top-K: `parlamento-ley-<n>` o, para códigos, `impo-codigo-<slug>`. */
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
  {
    q: "violencia de género medidas cautelares",
    esperado: "parlamento-ley-19580",
    nota: "es *la* Ley de Violencia hacia las Mujeres Basada en Género",
  },
  {
    q: "semana inglesa",
    esperado: "parlamento-ley-11887",
    nota: 'el título dice literalmente "DESCANSO SEMANAL. SEMANA INGLESA"',
  },
  {
    q: "concubinato",
    esperado: "parlamento-ley-18246",
    nota: "es *la* Ley de Unión Concubinaria",
  },
  {
    q: "maltrato animal",
    esperado: "parlamento-ley-18471",
    nota: "Ley de Protección, Bienestar y Tenencia de Animales",
  },
  {
    q: "codigo civil",
    esperado: "impo-codigo-codigo-civil",
    nota: "el Código Civil existe como norma propia; antes de los alias de código quedaba fuera del top-5, enterrado bajo las leyes que lo modifican (Track C)",
  },
  {
    q: "codigo penal",
    esperado: "impo-codigo-codigo-penal",
    nota: "ídem — sin alias solo salían leyes que lo modifican",
  },
  {
    q: "homicidio",
    esperado: "impo-codigo-codigo-penal",
    nota: "el homicidio se tipifica en el Código Penal (arts. 310 y ss.)",
  },
  {
    q: "sociedades comerciales",
    esperado: "parlamento-ley-16060",
    nota: "la 16060 *es* la Ley de Sociedades Comerciales; el top-5 eran puras modificatorias (Track C)",
  },
];
