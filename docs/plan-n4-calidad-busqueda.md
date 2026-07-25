# Plan N4 — Calidad de búsqueda + loop de aprendizaje

> Documento de planificación acordado el 2026-07-24 (charla Mauro ↔ Claude Code).
> Fuente de verdad de este esfuerzo. Complementa `docs/decisiones-busqueda.md`
> (principios del buscador) y las notas de memoria de Claude Code
> (`project_n4_calidad_busqueda`, `project_alias_leyes_panel`,
> `project_analitica_clics_dwell`).
>
> **Regla de trabajo: cada pieza de este plan se hace en su PROPIA rama**
> (`feat/n4-*`), en los repos que corresponda (backend `uruleyes`, frontend
> `uruleyes-frontend`, panel `uruleyes-panel`). Una pieza = una rama = un PR,
> para controlar el riesgo. Nada se mezcla en una sola rama gigante.

---

## 1. El problema (N4)

Cuando alguien busca un **concepto amplio** —"despido", "alquiler",
"jurisprudencia"— el buscador devuelve *cientos* de resultados en una lista
larga, mezclando normas viejas y nuevas, derogadas, y normas que apenas
mencionan la palabra al pasar. **La norma central queda enterrada** y el usuario
scrollea a ciegas.

N4 es el nivel 4 de un plan que nació al analizar las búsquedas del usuario
identificado por el hash `4a18ba4c` (dos sesiones con fricción). Los niveles
previos ya están en producción:

- **N1** — sinónimos sueltos (panel). ✅ en prod.
- **N2** — alias de leyes cargados (`cdpd`/`cpdc`→18418, `código de educación`/
  `ley de educación`→18437). ✅ en prod (2026-07-24).
- **N3** — infra: alias editable desde el panel. ✅ en prod (PR #28 backend, #4 panel).
- **N4** — este documento.

## 2. Principios que acotan N4

De `docs/decisiones-busqueda.md` (no negociables):

1. **Un solo Postgres.** Sin Elasticsearch/Neo4j/bases vectoriales externas.
2. **Sin LLM en query-time.** La IA va en la ingesta (precomputada). Query-time
   determinista y en milisegundos.
3. **Conceptos difusos, identificadores exactos.** Números de ley/artículo/
   decreto SIEMPRE a match exacto, nunca fuzzy (riesgo legal).
4. **El producto devuelve fuentes, no conclusiones jurídicas.** Nada de RAG que
   "redacta" una respuesta.
5. **Cada mejora se dispara por una queja real**, no por anticipación.
6. **Determinismo**: misma query → mismo resultado (el abogado lo valora). Esto
   es clave para el debate de "auto-tuning" (ver §6, pieza 5/6).

## 3. Estado del terreno (hechos verificados en prod, 2026-07-24)

- **`/api/buscar/leyes` es hoy puro FTS**: `ts_rank(l.tsv, …) * penalización_
  derogada * factor_feedback`, `ORDER BY rank DESC, numero_ley DESC`. Ordena
  solo por coincidencia de palabras. Tiene cascada AND→OR→sin_comillas,
  conteos por `tipo_norma` y reconteo escopado.
- **`/api/buscar/articulos` YA es híbrido** (FTS + semántica por RRF) y es el
  **espejo a copiar** para Track B: ventana FTS (`CANDIDATOS_FTS=200`, backbone
  navegable) fusionada con top-50 semántico (coseno sobre embedding, HNSW) vía
  `fusionarRRF` (`src/ranking.ts`, puro + testeado, `RRF_K=60`);
  `UMBRAL_SIM_SEMANTICA=0.85`, `PESO_RAMA_SEMANTICA=0.5`; `embeberConsulta`
  local (e5-small, ~10ms); `penalizados` (derogada 0.5) y `promovidos` (boost
  feedback) entran a la fusión; degrada a puro-FTS si no hay pgvector/embeddings.
- **`leyes.embedding vector(384)` (HNSW) está POBLADO pero SIN CABLEAR** en
  `/leyes` (el propio `Scrapper/CLAUDE.md` lo llama "the natural next step").
  Se genera de "Ley N: título\nresumen" junto al resumen de Gemini.
- **Cobertura de embedding/resumen/temas** (la restricción central):

  | tipo | total | con embedding/resumen | con temas |
  |---|---|---|---|
  | ley | 20.048 | 3.202 (16%) | 3.202 (16%) |
  | decreto | 22.372 | 0 | 0 |
  | constitución | 1 | 1 | 1 |

  El backfill de resúmenes va por `numero_ley DESC` → las leyes **recientes ya
  tienen** embedding y las viejas no. Verificado que los casos de los informes
  SÍ lo tienen: **LUC 19889, educación 18437, discapacidad 18418**.
- **El frontend YA tiene pestañas por corpus con conteo**: `Buscador.tsx`,
  `Scope = todas/leyes/decretos/artículos/constitucion/jurisprudencia`, cada
  `Tab` muestra `{n}`; jurisprudencia hasta tiene filtros de importancia/tipo
  que reconsultan al backend.
- **Analítica de clics + dwell EN PROD** recolectando (`eventos_navegacion`):
  dwell por (q_normalizada, fuente_id) es la métrica principal. Decisión previa:
  el ranking por dwell es de largo plazo, "hoy solo recolectar".

## 4. Track A — Filtros facetados: **DESCARTADO**

La idea era facetar por corpus/tipo y por rama del derecho. Se descartó porque:

1. Las **pestañas por corpus con conteo ya existen** (ver §3): "ver cuántos hay
   en cada corpus y saltar" ya está hecho.
2. La **faceta por rama/tema no sirve por cobertura**: `temas` cubre 16% de
   leyes y 0% de decretos. Facetar por algo con esa cobertura es engañoso.

Único sliver no hecho: refinar por año/vigencia *dentro* de una pestaña.
Marginal → nice-to-have lejano, fuera de alcance por ahora. (Cuando el backfill
suba la cobertura de `temas`, se puede reconsiderar la faceta por rama.)

## 5. Decisiones tomadas

- **Secuencia general de N4**: A (descartado) → B → C. Cada track su rama.
- **Track B — D1 (alcance refactor)**: espejo completo de `/articulos`, mantener
  lo que ya anda, sin reinventar.
- **Track B — D2 (tuning)**: perillas **fijas** en B (arrancar con los valores de
  artículos: `0.85`/`0.5`/`k=60`). El "ajuste" NO es online-automático (ver §6):
  lo maneja el loop de aprendizaje (rutina + revisión en panel).
- **Track B — D3 (conteos de pestañas)**: se mantienen como están (cálculo FTS,
  desacoplado del ranking) — no perder funcionalidad.
- **Track B — D5 (frontend)**: sin cambio visible en v1. Es solo mejor orden.
- **Golden queries**: la lista arranca semilla (~6, escritas a mano de los
  informes) y **crece con el tiempo vía la rutina**.
- **Autonomía del loop (autotuning)**: la rutina **propone todo, no aplica nada
  sola**. Todas las propuestas (sinónimos, alias, golden nuevas, cambios de
  perilla) quedan **en el panel** para que Mauro las revise. Para cambios de
  perilla, el panel debe mostrar el **antes/después simulado** (qué pasaría con
  las golden si se cambiara la perilla) antes de aprobar.

## 6. Sobre "que el sistema se ajuste solo" (realismo)

Hay que separar dos cosas:

- ❌ **Ranking autoajustado online sin humano** (que `umbral`/`peso` se muevan
  solos según comportamiento): proyecto grande y riesgoso. Choca con el
  determinismo (principio 6) y, sobre todo, **una sola perilla global mal puesta
  empeora TODAS las búsquedas de golpe**. No es un buen primer paso.
- ✅ **Loop de aprendizaje con revisión en panel** (lo acordado): la rutina
  **mide** (corre las golden + mira el dwell), **detecta** regresiones/
  oportunidades y **propone** ajustes al panel. Mauro aprueba. Auto-aplicar
  queda descartado por ahora — todo pasa por el panel.

## 7. Desglose completo, ordenado de MÁS FÁCIL a MÁS DIFÍCIL

Cada fila es una pieza con su propia rama.

| # | Pieza | Qué es | Esfuerzo | Depende de | Rama(s) |
|---|---|---|---|---|---|
| 1 | **Lista golden semilla** | ~6 búsquedas + la ley que debería salir arriba. Escrita a mano de los informes. **Decidido: vive en archivo versionado** (JSON/TS en el repo), no en DB todavía (ver §11-D1). | **S** | — | `feat/n4-golden-seed` (backend) |
| 2 | **Harness (evaluador) de ranking** | **Decidido: script de terminal** (`scripts/eval-ranking.ts`) + núcleo `evaluarGolden()` reusable. Corre el set golden contra `/leyes` y reporta en qué puesto sale la ley esperada (línea base). La comparación "actual vs propuesto" y el endpoint del panel se enchufan después (ver §11-D2/D3). | **M** | 1 | `feat/n4-eval-harness` (backend) |
| 3 | **Track B — ranking híbrido /leyes** | Sumar `leyes.embedding` al orden de `/leyes` (espejo de `/articulos`, RRF). La mejora de fondo. | **L** | 2 (validación) | `feat/n4-semantica-leyes` (backend) |
| 4 | **Perillas configurables (DB + panel)** | Hacer `umbral`/`peso`/etc. editables como sinónimos/alias (tabla + recarga en memoria) para aplicar tuning aprobado SIN deploy. | **M** | 3 | `feat/n4-ranking-params` (backend + panel) |
| 5 | **Rutina diaria de propuestas** | Claude Code lee el día anterior (`busquedas_log` + `eventos_navegacion`) y ESCRIBE propuestas (sinónimos, alias, golden nuevas, cambios de perilla). No aplica nada. | **L** | tabla de propuestas | `feat/n4-rutina-analisis` (backend; scheduling) |
| 6 | **Panel de propuestas** | Sección nueva del panel: ver cada propuesta, el antes/después simulado de un cambio de perilla, aprobar/rechazar. Al aprobar, se aplica. | **L** | 2, 4, 5 | `feat/n4-panel-propuestas` (backend + panel) |
| 7 | **Track C — norma dominante** | Tarjeta destacada / redirección por intención (ej. "jurisprudencia" → sugerir pestaña Sentencias). | **XL** | dwell acumulado + diseño | `feat/n4-norma-dominante` (backend + frontend) |

### Notas de dependencia
- **1 y 2 son la base de todo.** El harness (2) es literalmente la "simulación"
  que el panel (6) reusa; conviene diseñarlo pensando en ese doble uso.
- **3 (Track B)** se implementa *y valida* con 1+2 ya hechos.
- **4, 5, 6** son el loop de aprendizaje con revisión en panel. La rutina (5)
  puede empezar proponiendo sinónimos/alias/golden **antes de B** (no dependen
  del ranking); las propuestas de perilla dependen de 3+4.
- **7 (Track C)** último; depende de acumular dwell y de una decisión de diseño.

## 8. Recomendación de arranque

Empezar por **1 + 2** (golden semilla + harness de evaluación): el escalón más
fácil, da valor inmediato (medir el buscador hoy) y es cimiento obligado para B
*y* para el panel de propuestas. Luego **3 (Track B)**, y recién ahí las piezas
grandes del loop (4 → 5 → 6). Track C (7) al final.

## 9. Criterio de aceptación (piezas 1+2 IMPLEMENTADAS)

Set de "queries golden" = búsquedas reales + la norma que debería entrar al
top-5. Se corre ANTES y DESPUÉS de cada cambio de ranking para confirmar que
mejoró sin romper otras.

**Estado (rama `feat/n4-eval-golden`, 2026-07-25):** piezas 1 y 2 escritas y
verdes (241/241 tests, typecheck + lint limpios). Archivos: `src/eval/golden.ts`
(lista `GOLDEN`), `src/eval/evaluar.ts` (núcleo puro `evaluarGolden`),
`scripts/eval-ranking.ts` (runner contra `/api/admin/buscar/leyes`),
`src/__tests__/eval.test.ts`.

**Lista golden semilla** (6 casos, verificados en prod):

| q | esperado | fuente_id |
|---|---|---|
| "alquiler inquilino paga" | LUC | parlamento-ley-19889 |
| "código de educación" | Ley Gral. de Educación | parlamento-ley-18437 |
| "convención discapacidad" | CDPD | parlamento-ley-18418 |
| "eutanasia" | Ley de eutanasia | parlamento-ley-20431 |
| "inclusión financiera" | Ley de inclusión financiera | parlamento-ley-19210 |
| "violencia de género" | Ley integral | parlamento-ley-19580 |

**LÍNEA BASE del ranking actual (puro FTS), 2026-07-25 — 4/6 en top-5 (67%):**

| q | puesto de la esperada | top-5 |
|---|---:|:---:|
| alquiler inquilino paga | — (ni en top-20) | ✗ |
| código de educación | 1 | ✓ |
| convención discapacidad | 3 | ✓ |
| eutanasia | 2 | ✓ |
| inclusión financiera | 8 | ✗ |
| violencia de género | 1 | ✓ |

Los 2 que fallan ("alquiler inquilino paga"→LUC ausente; "inclusión
financiera"→19210 en 8º) son el objetivo directo de Track B (pieza 3): el FTS no
matchea la búsqueda conceptual contra título/resumen/temas de la norma central.
El caso "jurisprudencia" (NO llenar de leyes-ruido / redirigir a Sentencias) es de
Track C, no de este set de leyes.

## 10. Fuera de alcance / diferido (macro)

- Faceta por rama del derecho: diferida hasta que suba la cobertura de `temas`.
- Autotuning online sin humano: descartado (ver §6).
- Ranking por dwell directo: largo plazo; hoy la analítica solo recolecta y
  alimenta las propuestas de la rutina.

## 11. Deudas técnicas / cambios diferidos (NO OLVIDAR)

Decisiones de "empezar simple ahora, completar después". Cada una está atada a la
pieza que la retoma para que NO se pierdan. Al implementar esa pieza, revisar
esta lista.

- **D1 — Golden en archivo → tabla DB.** En la pieza 1 las golden viven en un
  archivo versionado (lo más simple). Cuando la **rutina (pieza 5)** proponga
  golden nuevas y el **panel (pieza 6)** las revise, hay que **migrar a una tabla
  `golden_queries`** (sembrada desde el archivo, patrón alias_leyes/sinonimos).
  → Retomar en pieza 5/6.
- **D2 — Evaluador: comparación "actual vs propuesto".** En la pieza 2 el
  evaluador solo mide la LÍNEA BASE (ranking actual). La comparación
  antes/después con perillas variables no existe hasta que **Track B (pieza 3)**
  introduzca las perillas (`umbral`/`peso`) y la **pieza 4** las haga
  configurables. → Retomar en piezas 3/4.
- **D3 — Evaluador: script → endpoint admin.** En la pieza 2 el evaluador es un
  script de terminal con núcleo `evaluarGolden()` reusable. El **panel (pieza 6)**
  debe envolver ese mismo núcleo en `GET /api/admin/eval` para mostrar la
  simulación en la web. → Retomar en pieza 6.
