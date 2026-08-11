/**
 * consultas-fragmento.ts
 * ──────────────────────────────────────────────────────────
 * Set de queries de evaluación del harness A/B de `fragmento`
 * (rama fix/fragmento-articulo): mide qué porcentaje de resultados
 * del top-K trae el término resaltado (<b>) en /api/buscar/leyes,
 * comparando la rama contra origin/main (ver scripts/eval-fragmento.ts
 * y scripts/ab-fragmento.sh).
 *
 * El set son las 25 consultas más usadas de `busquedas_log` de
 * producción (extraídas 2026-08-09, ventana 2026-07-16 → 2026-08-09,
 * endpoint `leyes`), con el criterio de quedarse solo con las que
 * tuvieron 3 o más `ip_hash` distintos — varios usuarios reales, no
 * tráfico de testing nuestro. Se usa el `q` CRUDO más frecuente de
 * cada una y no el `q_normalizada`, que reordena los tokens
 * alfabéticamente y no es lo que escribió nadie. Se descartó a mano
 * "hola" (no es una consulta legal). Van al final las 3 del libreto
 * del video, que no son tráfico real pero son el caso que motivó el
 * fix: normas grandes donde el match cae más allá de los 8000 chars.
 * ──────────────────────────────────────────────────────────
 */

export type ConsultaFragmento = {
  /** La búsqueda tal cual la escribiría un usuario. */
  q: string;
  /** Opcional: por qué / origen del caso. */
  nota?: string;
};

export const CONSULTAS_FRAGMENTO: ConsultaFragmento[] = [
  {
    q: "inquilino que no paga el alquiler",
    nota: "56 usuarios · 73 búsquedas",
  },
  {
    q: "violencia de género medidas cautelares",
    nota: "27 usuarios · 31 búsquedas",
  },
  {
    q: "normas sobre el campo después de 2015",
    nota: "13 usuarios · 22 búsquedas",
  },
  {
    q: "codigo civil",
    nota: "8 usuarios · 22 búsquedas",
  },
  {
    q: "despido",
    nota: "8 usuarios · 13 búsquedas",
  },
  {
    q: "Acoso laboral",
    nota: "7 usuarios · 7 búsquedas",
  },
  {
    q: "Pensión alimenticia",
    nota: "7 usuarios · 7 búsquedas",
  },
  {
    q: "Semana inglesa separada del descanso",
    nota: "6 usuarios · 6 búsquedas",
  },
  {
    q: "Trabajo",
    nota: "5 usuarios · 6 búsquedas",
  },
  {
    q: "jurisprudencia",
    nota: "5 usuarios · 5 búsquedas",
  },
  {
    q: "futbol interior",
    nota: "5 usuarios · 5 búsquedas",
  },
  {
    q: "Código penal",
    nota: "4 usuarios · 7 búsquedas",
  },
  {
    q: "Homicidio",
    nota: "4 usuarios · 5 búsquedas",
  },
  {
    q: "Lobisón",
    nota: "4 usuarios · 5 búsquedas",
  },
  {
    q: "whatsapp",
    nota: "4 usuarios · 5 búsquedas",
  },
  {
    q: "aborto",
    nota: "4 usuarios · 4 búsquedas",
  },
  {
    q: "jurisprudencia sobre accidentes de transito",
    nota: "3 usuarios · 6 búsquedas",
  },
  {
    q: "legitima defensa",
    nota: "3 usuarios · 5 búsquedas",
  },
  {
    q: "accidente transito",
    nota: "3 usuarios · 5 búsquedas",
  },
  {
    q: "\"Potestad tributaria de los gobiernos departamentales\"",
    nota: "3 usuarios · 5 búsquedas — con comillas: ruta de sintaxis explícita",
  },
  {
    q: "Ruidos molestos",
    nota: "3 usuarios · 5 búsquedas",
  },
  {
    q: "usucapion",
    nota: "3 usuarios · 5 búsquedas",
  },
  {
    q: "cgp",
    nota: "3 usuarios · 4 búsquedas",
  },
  {
    q: "Arrendamiento por LUC",
    nota: "3 usuarios · 4 búsquedas",
  },
  {
    q: "trabajo altura",
    nota: "3 usuarios · 4 búsquedas",
  },
  {
    q: "hijo natural no reconocido",
    nota: "Libreto del video · Código Civil art. 227 — norma grande, el match cae más allá de los 8000 chars",
  },
  {
    q: "posesión notoria",
    nota: "Libreto del video · Código Civil art. 44 — match en el char 10.252",
  },
  {
    q: "auxiliatoria de pobreza",
    nota: "Libreto del video · ley 16134 art. 93 — match en el char 39.210",
  },
];
