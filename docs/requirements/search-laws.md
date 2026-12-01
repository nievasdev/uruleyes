# Searching norms (laws, decrees, the Constitution)

`GET /api/buscar/leyes?q=&tipo=&page=&pageSize=` — one result per **norm**. Hybrid: full-text
search plus a semantic branch over norm summaries, fused with Reciprocal Rank Fusion.
Implementation: `src/api/buscar/leyes.ts` (handler), `leyes-core.ts` (pure ranking),
`matching-leyes.ts` (candidate queries), `titulo-matching.ts`.

How the query text is read (identifiers, dates, synonyms, typos, aliases) is in
[query-interpretation.md](query-interpretation.md); the curated levers (feedback boost,
featured norm, suggestions) are in [ranking-levers.md](ranking-levers.md).

Tests named below live in `src/__tests__/api.int.test.ts` unless another file is given.

## Requirements

- **R-16 — `q` is required.** A missing or blank `q` answers 400. A query that leaves neither
  terms nor filters also answers 400.
- **R-17 — `tipo` narrows to one kind of norm.** `ley`, `decreto` or `constitucion`; any other
  value answers 400. An identifier in the query wins over a contradicting `tipo` (`decreto
  86/2025` with `tipo=ley` still finds the decree), and a law number forces `tipo=ley`
  because decree numbering restarts every year.
- **R-18 — A query with only filters lists the matching norms.** No terms left (a number, a
  date range, a decree) → `modo: "filtros"`, newest law number first, exact total, no
  relevance score, a fragment from the start of the norm and `articulo: null`.
- **R-19 — A query with terms searches AND first, then OR.** All terms required; if nothing
  matches, any term (`modo: "or"`) ranked by how many matched.
- **R-20 — An exact phrase falls back to the words.** A quoted phrase that matches nothing is
  searched again without the quotes (synonyms and typo correction apply again) and the answer
  says `modo: "sin_comillas"`, `frase_exacta: false`. `frase_exacta` is `true` only when the
  results really come from the quoted phrase. A quoted phrase of filler words, or an
  unclosed quote, does not fail. Filters in the query survive the fallback.
- **R-21 — Hybrid ranking.** Up to 200 full-text candidates (`BUSCAR_CANDIDATOS_FTS`) and the
  semantic candidates over the norm embeddings (cosine ≥ 0.85, up to 50) are fused with RRF
  (k = 60). The semantic branch weighs 0.25 against 1 for full-text, because only part of the
  corpus has summaries yet (`BUSCAR_PESO_RAMA_SEMANTICA_LEYES`). Each hit says where it came
  from: `origen` = `fts`, `semantica` or `ambos`. Without pgvector or embeddings the search is
  full-text only and says `semantica: false`.
- **R-22 — Repealed norms rank lower, but never disappear.** A norm marked `derogada` has its
  score halved in conceptual searches. Asked for by number, a repealed norm comes back without
  any penalty.
- **R-23 — The norm named by its full title comes first.** If a candidate's complete title
  (ignoring case, accents, punctuation and a leading "Ley de") equals the query, it moves to
  the top. It only reorders, never inserts. It does not apply when the title only matches one
  of its segments, nor to amending norms (titles starting with "Modificaciones", "Prórroga",
  etc.). Can be turned off with `BUSCAR_PROMOVER_TITULO_EXACTO=0`.
- **R-24 — A code alias puts the code first.** A query whose alias points to a code (see R-11)
  puts that code first, inserting it if no branch brought it — but only if it passes the active
  filters (`tipo`, dates), and never when the query also has a law number. A query that is
  only the alias is not a 400.
- **R-25 — The fragment comes from the article that matches.** Each hit carries a highlighted
  `fragmento` and the `articulo` number it comes from. Repealed articles lose to a current one
  when choosing it. For a norm named by its full title, the fragment comes from the start of
  the norm instead of a deep article that happens to contain the words.
- **R-26 — Counts per tab.** `conteos.ley` and `conteos.decreto` are the size of the list each
  tab would show for the same query; `conteos.constitucion` counts **articles**, exactly what
  `/api/buscar/articulos?tipo=constitucion` returns for the same query. Counts are computed
  for every response, with or without `tipo`.
- **R-27 — Real pagination.** `page` (default 1) and `pageSize` (default 20, at most 100) cut
  the fused list; every page is reachable. `total` is the navigable list; `totalCoincidencias`
  is the honest match count, larger when the full-text window was truncated.
- **R-28 — Transparent envelope.** Every response says how the query was read: `q`, `modo`,
  `frase_exacta`, `filtros` (law/article/decree number, decree year, Constitution, date range,
  `tipo`, and for code aliases `fuente_id`/`titulo_norma`, null here because this endpoint
  promotes instead of narrowing), the leftover `texto_conceptual` (empty when the query was
  only an alias), `sinonimos`, `correcciones` and `sugerencia`.
- **R-29 — Article filters reach annexes.** An article number filter also matches the annex
  variants of that article (`11 (Anexo)`).
- **R-30 — Same logic for the internal channel.** `/api/admin/buscar/leyes` answers exactly the
  same envelope, but is not logged (see [admin.md](admin.md)).

## Acceptance criteria

### Validation and filters

- **CA-35** (R-16) — Given no `q`, then 400; given `q=ley` (only a filler word, no filter), then
  400 on `/leyes` and on `/articulos`.
  *Covered by:* `GET /api/buscar/leyes sin q → 400`; *the `q=ley` case by (branch `test/cobertura-api`, not merged yet):* `api.sentencias-bordes.int.test.ts › Búsquedas sin términos ni filtros → 400` (two cases).
- **CA-36** (R-17) — Given `tipo=municipal`, then 400.
  *Covered by:* `GET /api/buscar/leyes?q=despido&tipo=municipal → 400 (tipo inválido)`.
- **CA-37** (R-17) — Given `despido` with `tipo=decreto`, then only decrees come back, but
  `conteos` still has both kinds; with `tipo=ley`, then only laws.
  *Covered by:* `…&tipo=decreto → solo decretos, pero conteos trae ambos tipos`, `…&tipo=ley → solo leyes`.
- **CA-38** (R-17) — Given `despido` without `tipo`, then laws and decrees come mixed and
  `conteos.ley + conteos.decreto` equals the total.
  *Covered by:* `…?q=despido sin tipo → trae leyes y decretos mezclados`, `…?q=despido → conteos.ley + conteos.decreto == total sin filtrar`.
- **CA-39** (R-17, R-18) — Given `ley 20000`, then the law number filter applies, `tipo` is
  forced to `ley` and `conteos.decreto` is 0.
  *Covered by:* `…?q=ley 20000 → filtro exacto por número (modo filtros)`, `…?q=ley 20000 → filtro por numero_ley fuerza tipo=ley, conteos.decreto=0`.
- **CA-40** (R-17) — Given `decreto 86/2025` with `tipo=ley`, then the decree is found anyway.
  *Covered by:* `…?q=decreto 86/2025&tipo=ley → el identificador de decreto gana sobre ?tipo= contradictorio`; also `leyes-matching.test.ts › construirFiltrosLeyes › precedencia…` (three cases).
- **CA-41** (R-18) — Given `decreto 86/2025`, `decreto 86`, `ley 20000 articulo 1` or
  `constitucion`, then the matching filter applies exactly.
  *Covered by:* `…?q=decreto 86/2025 → filtro exacto…`, `…?q=decreto 86 → sin año, matchea igual`, `…?q=ley 20000 articulo 1 → combina…`, `…?q=constitucion → filtra tipo_norma='constitucion'`.
- **CA-42** (R-18) — Given a filter-only query, then `articulo` is null.
  *Covered by:* `fragmento sobre el artículo que matchea › modo filtros (sin texto conceptual): articulo es null`.
- **CA-43** (R-29) — Given `decreto 50021/2022 articulo 11` where article 11 only exists as
  `11 (Anexo)`, then the norm is found.
  *Covered by:* `filtro por número de artículo incluye las variantes de anexo › /api/buscar/leyes?q="decreto 50021/2022 articulo 11"…`.

### Matching and fallbacks

- **CA-44** (R-19, R-25) — Given `despido`, then the law that contains it comes back with a
  highlighted fragment.
  *Covered by:* `GET /api/buscar/leyes?q=despido → encuentra la ley con fragmento resaltado`.
- **CA-45** (R-19) — Given a long query whose terms never all appear together, then `modo` is
  `or` and results are ranked by matching terms.
  *Covered by:* `…?q="frase que no existe" despido (frase + término suelto) → retry OR gana antes de la cascada sin_comillas`. *Plain long-question case: no test yet.*
- **CA-46** (R-20) — Given a quoted phrase that exists, then `modo: "and"`, `frase_exacta: true`.
  *Covered by:* `frase exacta entre comillas y cascada 'sin comillas' › …?q="frase exacta que existe" → modo=and, frase_exacta=true`.
- **CA-47** (R-20) — Given a quoted phrase that does not exist as written, then `modo:
  "sin_comillas"` and results for the words.
  *Covered by:* `› …?q="despido trabajador" (orden invertido…) → cae a sin_comillas`.
- **CA-48** (R-20) — Given a quoted phrase plus `ley 20000`, then the fallback keeps the law
  number filter.
  *Covered by:* `› …?q="despido trabajador" ley 20000 → el fallback preserva el filtro numero_ley`.
- **CA-49** (R-20) — Given `"de la"` or an unclosed quote, then 200 and no fallback.
  *Covered by:* `› …?q="de la" (puras stopwords) → 200, modo NO pasa a sin_comillas`, `› …?q="despido (comilla sin cerrar) → 200, sin crash`.
- **CA-50** (R-07) — Given `inquilino`, then norms about `arrendatario` are found.
  *Covered by:* `GET /api/buscar/leyes?q=inquilino → expande sinónimo a arrendatario`.

### Ranking

- **CA-51** (R-21) — Given semantic weight 1, then a norm found only semantically appears with
  `origen: "semantica"`; with weight 0, then the full-text-only norm wins the order.
  *Covered by:* `api.perillas.peso-leyes.int.test.ts` (both cases).
- **CA-52** (R-22) — Given `concurso` with a repealed and a current equivalent norm, then the
  repealed one ranks lower; given `ley 20003` (repealed), then it comes back unpenalized.
  *Covered by:* `…?q=concurso → la derogada queda debajo de la vigente equivalente`, `…?q=ley 20003 → por número la derogada se devuelve sin penalizar`.
- **CA-53** (R-23) — Given `custodia compartida` where another norm ranks better by text, then
  the norm titled exactly so comes first.
  *Covered by:* `…?q=custodia compartida → REGLA 1 promueve…`; `api.promocion-titulo.int.test.ts` (four cases, including "reorders, never inserts").
- **CA-54** (R-23) — Given titles that match only by segment (`LEY DE MUERTE DIGNA; EUTANASIA`
  for `eutanasia`) or amending norms (`MODIFICACIONES DE LA LEY 19.210…`), then they are not
  promoted.
  *Covered by:* `titulo-matching.test.ts › tituloPromovible` (all `NO promueve` cases), `buscar-leyes-core.test.ts › aplicarPromocionTitulo › una MODIFICATORIA nunca se promueve…`.
- **CA-55** (R-24) — Given a query that is only a code alias, then 200 with the code first.
  *Covered by:* `/api/buscar/leyes con alias de fuente_id › query = SOLO el alias -> 200 (no 400)…`.
- **CA-56** (R-24) — Given a code alias plus `tipo` that excludes it, then the code is not
  inserted; given a code alias plus a date and no other term, then the corpus is not listed.
  *Covered by:* `/api/buscar/leyes alias de fuente_id que INSERTA › respeta el filtro ?tipo=…`, `› fija el bug real: alias + fecha SIN ningún término propio…`.
- **CA-57** (R-23, R-24) — Given both promotions apply to different norms, then the alias wins
  first place.
  *Covered by:* `buscar-leyes-core.test.ts › rankearLeyes › orden título→alias…`.

### Fragment, counts, pagination, envelope

- **CA-58** (R-25) — Given a norm with a repealed article that matches more often than a
  current one, then the fragment comes from the current one; given a quoted phrase, then it
  comes from the article with the phrase.
  *Covered by:* `fragmento sobre el artículo que matchea › penaliza artículos derogados…`, `› ruta websearch…`.
- **CA-59** (R-24, R-25) — Given the Código Civil inserted by its alias, then it comes first and
  its fragment comes from its start, not from article 187.
  *Covered by:* `api.alias-fragmento.int.test.ts` (four cases).
- **CA-60** (R-26) — Given any query, then `conteos.constitucion` equals the total of
  `/api/buscar/articulos?tipo=constitucion` for that query, including for law and decree
  identifiers, and is 0 when nothing matches.
  *Covered by:* `Reconteo por tipo en /api/buscar/leyes…` (six cases).
- **CA-61** (R-27) — Given more results than one page, then every page is reachable.
  *Covered by:* `GET /api/buscar/leyes → paginación real (toda página alcanzable)`.
- **CA-62** (R-28) — Given a bare code alias, then `filtros.fuente_id` is null and
  `texto_conceptual` is empty; given an alias plus a term, then `texto_conceptual` is the term.
  *Covered by:* `filtros.fuente_id/titulo_norma/texto_conceptual › el mismo apodo pelado en /api/buscar/leyes…`, `› apodo + término extra…`, `› apodo PELADO (soloAlias)…`.
