# Searching articles

`GET /api/buscar/articulos?q=&tipo=&page=&pageSize=` — one result per **article**, the main
search of the lawyer-facing UI. Hybrid: full-text search plus a semantic branch over article
embeddings, fused with Reciprocal Rank Fusion. Implementation: `src/api/buscar/articulos.ts`
(handler), `articulos-core.ts` (pure parts), `matching-articulos.ts`, `ranking.ts`.

Validation, `tipo`, the AND → OR cascade, the quoted-phrase fallback, pagination and the
envelope behave as in [search-laws.md](search-laws.md) (R-16, R-17, R-19, R-20, R-27, R-28).
This file covers what is specific to articles.

Tests named below live in `src/__tests__/api.int.test.ts` unless another file is given.

## Requirements

- **R-31 — Hybrid ranking over articles.** Up to 200 full-text candidates
  (`BUSCAR_CANDIDATOS_FTS`) and up to 50 semantic candidates with cosine ≥ 0.85
  (`BUSCAR_UMBRAL_SIM_SEMANTICA`) are fused with RRF (k = 60). The semantic branch weighs 0.5
  against 1 for full-text (`BUSCAR_PESO_RAMA_SEMANTICA`): it complements word matches instead
  of competing with them. An article in both branches adds both scores. Each hit says its
  `origen` (`fts`, `semantica`, `ambos`).
- **R-32 — Clean degradation.** Without pgvector or without embeddings the search is
  full-text only, every hit is `origen: "fts"` and the response says `semantica: false`.
- **R-33 — Filters apply to both branches.** Date ranges, law, decree and article numbers, the
  Constitution and `tipo` restrict the full-text and the semantic candidates alike.
- **R-34 — Repealed articles rank lower.** An article of a repealed norm, or an article that is
  itself repealed (`derogado_por`), has its fused score halved: it sinks but stays.
- **R-35 — Article filters are exact, annexes included.** `articulo 11` matches `11`,
  `11 (Anexo)` and `11 (Anexo 2)`, and both when a norm has its own `11` and an annex `11`;
  `articulo 1` never matches `11`. `articulo 26` matches article 26 of every norm, including
  the Constitution; `articulo 26 de la constitucion` only the Constitution's.
- **R-36 — A bare code alias lists the code.** A query that is only a code alias (`codigo
  civil`) returns the articles of that code, in article order (`modo: "filtros"`), ignoring
  `tipo`; the envelope resolves `filtros.fuente_id` and `filtros.titulo_norma`.
- **R-37 — A code alias with more terms boosts the code.** With extra terms, the code's
  articles are multiplied by 3 instead of filtered, so a code with thousands of articles does
  not bury everything else; when the code also has an approved feedback boost, the larger
  factor wins, never the sum.
- **R-38 — Approved feedback boosts every candidate article of the norm.** See
  [ranking-levers.md](ranking-levers.md); here the boost is mapped only to the articles that
  are already candidates, never to the whole norm.
- **R-39 — Honest totals.** `total` is the navigable fused list; `totalCoincidencias` is the
  exact full-text count plus the semantic-only extras, never lower than the full-text count.
- **R-40 — Every hit links to its norm.** Each article comes with its norm's metadata (number,
  type, year, title, dates, access and repeal status) and a fragment highlighted with `<b>`.

## Acceptance criteria

- **CA-63** (R-32) — Given no embeddings, then `despido` returns full-text hits, all
  `origen: "fts"`.
  *Covered by:* `GET /api/buscar/articulos?q=despido → FTS puro (sin embeddings), origen fts`.
- **CA-64** (R-31) — Given an article found by both branches, then it ranks first; given a
  semantic-only hit and a full-text hit at the same position, then the full-text one ranks
  higher.
  *Covered by:* `ranking.test.ts › fusionarRRF › un id en ambas ramas suma score y queda primero`, `› la rama semántica pesa menos…`.
- **CA-65** (R-31) — Given the fusion, then it returns the whole union, untruncated, with the
  origin of each id, and handles empty branches.
  *Covered by:* `ranking.test.ts › fusionarRRF › devuelve la lista completa…`, `› marca el origen de cada id`, `› maneja ramas vacías`.
- **CA-66** (R-20, R-31) — Given semantic search on and a quoted phrase whose words exist but not
  in that order, then `modo: "sin_comillas"`, `frase_exacta: false`; given a phrase with words
  that exist nowhere, then semantic results with `frase_exacta: false`; given a literal match,
  then `frase_exacta: true`, `modo: "and"`.
  *Covered by:* `api.semantica.int.test.ts` (first three cases).
- **CA-67** (R-20) — Given `"trabajador despedido tiene derecho"` (exists), then `modo: "and"`,
  `frase_exacta: true`; given `"despido trabajador"` (does not), then `sin_comillas`, keeping a
  `ley 20000` filter.
  *Covered by:* the three `GET /api/buscar/articulos?q="…"` cases of `frase exacta entre comillas y cascada 'sin comillas'`.
- **CA-68** (R-17) — Given `tipo=decreto`, then only decree articles; given `tipo=municipal`,
  then 400.
  *Covered by:* `…/articulos?q=despido&tipo=decreto → solo artículos de decretos`, `…&tipo=municipal → 400`.
- **CA-69** (R-34) — Given `concurso`, then the article of the repealed norm sinks; given
  `decomiso`, then the article with its own `derogado_por` sinks even though no norm is
  repealed.
  *Covered by:* `…/articulos?q=concurso → el artículo de la derogada cae al fondo`, `…?q=decomiso → el artículo con derogado_por cae al fondo…`.
- **CA-70** (R-34) — Given a penalized id, then it sinks but is not removed; without penalties
  the order is untouched; a penalty also reduces the summed score of an id in both branches.
  *Covered by:* `ranking.test.ts › fusionarRRF › la penalización hunde pero no elimina`, `› sin map de penalizados…`, `› penaliza también la contribución sumada…`.
- **CA-71** (R-35) — Given `articulo 26`, then both the law's and the Constitution's article
  26; given `articulo 26 de la constitucion`, then only the Constitution's.
  *Covered by:* `…/articulos?q=articulo 26 → filtra por número, ambos…`, `…?q=articulo 26 de la constitucion → solo la Constitución`.
- **CA-72** (R-35) — Given `articulo 11`, then `11`, `11 (Anexo)` and `11 (Anexo 2)` match, and
  both when a norm has its own and an annex 11; given `articulo 1`, then neither `11` nor
  `11 (Anexo)` match.
  *Covered by:* the five `'/api/buscar/articulos?q="articulo 11"…'` / `"articulo 1"` cases.
- **CA-73** (R-33, R-35) — Given `articulo 1 del decreto 86/2025`, then both filters combine.
  *Covered by:* `…/articulos?q=articulo 1 del decreto 86/2025 → combina…`.
- **CA-74** (R-36) — Given a bare code alias, then 200, `modo: "filtros"`, only the code's
  articles in article order, `tipo` ignored, `filtros.fuente_id` and `titulo_norma` resolved.
  *Covered by:* `query = SOLO el alias -> 200 (no 400) en /api/buscar/articulos`, `apodo pelado en /api/buscar/articulos -> filtros.fuente_id y filtros.titulo_norma resueltos`, `/api/buscar/articulos con alias pelado de código (soloAlias) › a)…`, `› d)…`.
- **CA-75** (R-37) — Given an alias and no feedback, then the boost is the fixed alias factor;
  given both, then the larger one wins, never the sum.
  *Covered by:* `buscar-articulos-core.test.ts › mapearPromovidosArticulos` (six cases).
- **CA-76** (R-38) — Given an approved proposal for a norm, then every candidate article of
  that norm is boosted.
  *Covered by:* `POST /api/feedback… › la misma aprobación boostea TODOS los artículos candidatos de la norma…`.
- **CA-77** (R-38) — Given a promoted id that no branch brought, then it is not added to the
  list.
  *Covered by:* `ranking.test.ts › fusionarRRF — promovidos › promovido que no aparece en ninguna rama no se agrega a la lista`.
- **CA-78** (R-39) — Given `BUSCAR_CANDIDATOS_FTS=2` and four matching norms, then `total` is
  truncated but `totalCoincidencias` counts four, and the log stores the honest count.
  *Covered by:* `api.perillas.int.test.ts › BUSCAR_CANDIDATOS_FTS=2…`, `› registra en busquedas_log.total el totalCoincidencias honesto…`; `ranking.test.ts › totalCoincidencias` (two cases).
- **CA-79** (R-27) — Given more results than one page, then every page is reachable.
  *Covered by:* `GET /api/buscar/articulos → paginación real (toda página alcanzable)`.
- **CA-80** (R-31) — Given the leyes-specific threshold differs from the articles one, then each
  endpoint uses its own.
  *Covered by:* `api.perillas.int.test.ts › BUSCAR_UMBRAL_SIM_SEMANTICA_LEYES=0.9 vs UMBRAL_SIM_SEMANTICA=0.85…`.
