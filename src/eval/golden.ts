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

  // ── Tanda 2026-08-13: tratados y anexos ────────────────────────────────
  // El set no tenía NINGUNA entrada sobre tratados internacionales ni sobre
  // normas cuyo articulado vive en un anexo aparte, así que medía "sin
  // regresión" con un instrumento que no apuntaba a esa zona — justo la que
  // cambió al bajar los tratados, recuperar el texto suelto y reconocer la
  // numeración romana. Las seis entran hoy en el top-5; están para que si
  // algo las rompe, se note.
  {
    q: "acuerdo mercosur reconocimiento de titulos",
    esperado: "parlamento-ley-20196",
    nota: "el articulado vive en el Acuerdo anexo, no en la ley aprobatoria (que tiene un artículo único)",
  },
  {
    q: "convencion de las naciones unidas contra la corrupcion",
    esperado: "parlamento-ley-18056",
    nota: "compite con la Convención Interamericana (17861), que es otra norma legítima — por eso sale 2da, no 1ra",
  },
  {
    q: "tratado del rio de la plata",
    esperado: "parlamento-ley-14145",
    nota: "tratado cuyo articulado está numerado en ROMANOS (Artículo I..XCII)",
  },
  {
    q: "contaminacion por buques hidrocarburos",
    esperado: "parlamento-ley-14885",
    nota: "MARPOL: el caso testigo del texto que el parser descartaba (sus Anexos técnicos eran 295 KB perdidos)",
  },
  {
    q: "reglamento vitivinicola mercosur",
    esperado: "impo-decreto-325-1997",
    nota: "reglamento técnico con numeración decimal propia (2.1., 3.1.): sus capítulos se recuperan como artículos 'Capítulo N'",
  },
  {
    q: "reconocimiento de titulos docentes extranjeros",
    esperado: "impo-decreto-200-2022",
    nota: "el caso que originó todo el trabajo de anexos (consulta real de una suscriptora)",
  },
];
