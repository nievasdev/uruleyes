# Query interpretation

How the free text a user types is turned into filters and search terms, before any search
runs. Deterministic: the same query always gives the same interpretation, and no model runs.
Implementation: `interpretarQuery()` in `src/api/buscar/interpretar.ts`.

Tests named below live in `src/__tests__/busqueda.test.ts` unless another file is given.

## Requirements

- **R-01 — Law numbers are exact.** `ley 19.889`, `ley nº 18.331` and a query that is only a
  number become an exact filter on the law number. Never a fuzzy or partial match.
- **R-02 — Article numbers are exact.** `articulo 26`, `artículo 26`, `art. 26` and `art 26`
  (any case) become an exact article filter. Roman numerals (`articulo III`, `art. xi`) are
  accepted only when they are canonical; words that merely start with "art" are not
  articles.
- **R-03 — The Constitution is recognized by name.** `constitución` (with or without accent)
  restricts the search to the Constitution, alone or together with an article number.
- **R-04 — Decree numbers are exact.** `decreto 242/2019`, `242-2019`, `242 de 2019`,
  `242 del (año) 2019`, `nº`/`n°`/`n.` prefixes and the plural `decretos` become an exact
  decree number + year filter. IMPO-style short years are expanded: three digits are 1900s
  when ≥ 900, otherwise 2000s (`324/007` → 2007); two digits are 2000s up to the current
  year, otherwise 1900s. The textual form (`del 07`) needs four digits, because a short
  number there is ambiguous. Without a year, only the number is filtered (numbering restarts
  every year). A decree year never becomes a date filter or leftover text.
- **R-05 — Relative dates become a promulgation date range.** `después de 2020`,
  `antes de 1995`, `entre 2018 y 2020`, `en 2019`, `del 2024`, `desde`/`hasta`.
- **R-06 — Filler words are dropped.** Domain words (`ley`, `leyes`, `norma`, `normas`) and
  Spanish function words and query-framing verbs (`buscame`, `quiero`, `tengo`, …) are not
  search terms. The list is curated by hand and keeps words that are legal content in
  context, such as `estado` (the State).
- **R-07 — Colloquial words expand to their legal terms.** Each term is searched together with
  its synonyms (`inquilino` → `arrendatario`, `seña` → `arras`). The lookup ignores accents.
  The dictionary can be edited from the admin panel.
- **R-08 — Explicit search syntax is honored as written.** Quotes, `OR` and `-term` turn off
  synonym expansion and are passed to the engine as typed.
- **R-09 — Typos in concepts are corrected and reported.** A term of four letters or more that
  is not in the corpus vocabulary and has no synonym is replaced by the closest corpus word
  (trigram similarity ≥ 0.3; ties broken by phonetic equality, then edit distance, then
  similarity, then length). The corrected term goes through synonyms again. Every correction
  is reported back ("¿quisiste decir…?"). Identifiers are extracted first and never corrected.
- **R-10 — Nicknames of laws resolve to the law.** Known aliases (`luc`, `ley de urgente
  consideración`) resolve to the law number, optionally with an article, case- and
  accent-insensitive, and only as whole words. The aliases can be edited from the admin panel.
- **R-11 — Nicknames of codes promote the code.** An alias that points to a norm without a law
  number (a code, by `fuente_id`) marks that norm to be promoted, and keeps the query text so
  the search still runs. The longest matching alias wins. When removing the alias leaves only
  a filter (a date or an article), the alias text is kept as the query.
- **R-12 — Equivalent queries share a key.** A normalized key — the conceptual terms without
  accents, deduplicated and sorted — identifies "the same question" regardless of word order.
  It is empty when the query has only identifiers, filters or filler words.
- **R-13 — The semantic branch runs only on concepts.** It applies when there is conceptual
  text and semantic search is operational (pgvector and embeddings present); never for a pure
  filter query. Quoted phrases still count as concepts.

## Acceptance criteria

### Identifiers

- **CA-01** (R-01) — Given `ley 19.889`, then the law filter is `19889` and no text remains.
  *Covered by:* `interpretarQuery — número de ley › extrae 'ley 19.889' como numeroLey y deja el texto vacío`.
- **CA-02** (R-01) — Given a query that is only a number, then it is a law number filter.
  *Covered by:* `› acepta un q puramente numérico`.
- **CA-03** (R-01) — Given `ley nº 18.331`, then the law filter is `18331`.
  *Covered by:* `› acepta 'ley nº 18.331'`.
- **CA-04** (R-01) — Given a query without a law, then no law number is invented.
  *Covered by:* `› no inventa número cuando no hay ley`.
- **CA-05** (R-02) — Given `articulo 26`, `artículo 26`, `art. 26`, `art 26` or upper case,
  then the article filter is `26`.
  *Covered by:* `interpretarQuery — número de artículo y Constitución › extrae 'articulo 26'…`, `› acepta 'artículo 26'`, `› acepta 'art. 26'`, `› acepta 'art 26'`, `› acepta mayúsculas`.
- **CA-06** (R-02) — Given `artesanal 5`, then there is no article filter.
  *Covered by:* `› no confunde una palabra que empieza con 'art' con el prefijo`.
- **CA-07** (R-02) — Given `articulo III de la ley 16174`, `articulo iii` or `art. XI`, then
  the article filter is the roman numeral; given `articulo mil` or `articulo vil`, then there
  is none and the text is kept.
  *Covered by:* `› 'articulo III de la ley 16174'…`, `› acepta romanos en minúsculas`, `› 'art. XI'…`, `› 'articulo mil' NO es un romano válido`, `› 'articulo vil' NO es un romano válido`.
- **CA-08** (R-03) — Given `articulo 26 de la constitucion` (or with accent), then the filter
  is article 26 of the Constitution and no text remains; given `la constitucion` alone, then
  only the Constitution filter applies.
  *Covered by:* `› 'articulo 26 de la constitucion'…`, `› acepta 'constitución' con tilde`, `› 'la constitucion' sola activa soloConstitucion…`.
- **CA-09** (R-01, R-02) — Given `ley 19889 articulo 5`, then both filters apply.
  *Covered by:* `› 'ley 19889 articulo 5' combina numeroLey + numeroArticulo`.
- **CA-10** (R-04) — Given `decreto 242/2019` in any accepted spelling, then the filter is
  decree 242 of 2019.
  *Covered by:* `interpretarQuery — número de decreto › extrae 'decreto 242/2019'…` and the `acepta …` cases for `242-2019`, `242 de 2019`, `242 del 2019`, `242 del año 2019`, `nº 242/2019`, `n° 242`, `n. 242`, plural.
- **CA-11** (R-04) — Given `decreto 242` without a year, then the year is empty; given
  `decreto` alone, then there is no decree filter.
  *Covered by:* `› 'decreto 242' sin año deja anioDecreto en null`, `› 'decreto' solo (sin número) no activa el filtro`.
- **CA-12** (R-04) — Given `324/007`, `324/988`, `324-007`, `324/07`, `324/88`, then the years
  are 2007, 1988, 2007, 2007 and 1988; given `324 del 07`, then no year is extracted.
  *Covered by:* `› acepta 'decreto 324/007'…`, `› acepta 'decreto 324/988'…`, `› acepta 'decreto 324-007'…`, `› acepta 'decreto 324/07'…`, `› acepta 'decreto 324/88'…`, `› 'decreto 324 del 07' NO extrae año`.
- **CA-13** (R-04, R-05) — Given `decreto 242 de 2019` or `decreto 324/007`, then no date
  filter is created and the year is not left as text.
  *Covered by:* `› 'decreto 242 de 2019' no genera filtro de fechas`, `› 'decreto 324/007' no genera filtro de fechas ni deja el año como texto residual`.
- **CA-14** (R-02, R-04) — Given `artículo 3 del decreto 242/2019`, then article, decree and
  year filters all apply.
  *Covered by:* `› 'artículo 3 del decreto 242/2019' combina…`.

### Dates and filler words

- **CA-15** (R-05) — Given `después de 2020`, `entre 2018 y 2020`, `antes de 1995`, `en 2019`,
  then the ranges are 2021–, 2018–2020, –1994 and 2019.
  *Covered by:* `interpretarQuery — rangos de fecha relativos` (four cases).
- **CA-16** (R-05, R-06) — Given `leyes del 2024`, then there is only a 2024 date filter and no
  text.
  *Covered by:* `› 'leyes del 2024' → solo filtro de fecha, sin término conceptual`.
- **CA-17** (R-06) — Given `el Estado y los bienes del Estado`, then `estado` is kept as a term.
  *No test yet.*
- **CA-18** (R-06) — Given a conversational query (`mi jefe me despidió y tengo dudas, buscame
  todo sobre despido`), then only content words remain.
  *No test yet.*

### Synonyms and syntax

- **CA-19** (R-07) — Given `inquilino`, `estafaron`, `seña`, `whatsapp` or `mascotas`, then each
  is searched together with its legal synonyms.
  *Covered by:* `interpretarQuery — sinónimos coloquial→jurídico › expande 'inquilino'…`, `› expande 'estafaron'…`, `› expande 'seña' a 'arras'`, `› expande 'whatsapp'…`, `› expande 'mascotas'…`.
- **CA-20** (R-07) — Given `usucapion` without accent, then the entry `usucapión` applies.
  *Covered by:* `› matchea 'usucapion' sin tilde vía SINONIMOS_SIN_TILDES`.
- **CA-21** (R-07) — Given two different terms, then both are required (AND).
  *Covered by:* `› arma un AND entre tokens distintos`.
- **CA-22** (R-07) — Given the dictionary is replaced from the panel, then new queries use the
  new dictionary.
  *Covered by:* `› setSinonimos reemplaza el diccionario activo`.
- **CA-23** (R-08) — Given a query with quotes, `OR` or `-term`, then no synonyms are added.
  *Covered by:* `› no aplica sinónimos cuando hay sintaxis explícita de buscador`.

### Typos

- **CA-24** (R-09) — Given a term that is not in the corpus, then it is replaced by the closest
  word and the correction is reported.
  *Covered by:* `interpretarQuery — corrección de typos › corrige un token que no existe en el corpus y lo reporta`.
- **CA-25** (R-09) — Given a term shorter than four letters or with a synonym, then it is not
  sent to correction.
  *Covered by:* `› no manda a corregir tokens cortos (<4) ni con sinónimo`.
- **CA-26** (R-09) — Given `despdio`, `jenero` and `coletiva` against the real corpus, then they
  become `despido`, `genero` (not `enero`) and `colectiva`.
  *No test yet* (needs the corpus vocabulary; an integration test with a seeded vocabulary).

### Aliases

- **CA-27** (R-10) — Given `luc articulo 150`, then the filter is law 19.889, article 150, with
  no text search.
  *Covered by:* `interpretarQuery — alias de leyes conocidas › 'luc articulo 150' resuelve…`.
- **CA-28** (R-10) — Given `LUC`, `la luc` or `ley de urgente consideración` (with or without
  accent), then it resolves to law 19.889; given `lucha`, then it does not.
  *Covered by:* `› acepta la sigla sola…`, `› acepta la frase 'ley de urgente consideración'…`, `› no confunde palabras que contienen la sigla ('lucha')`.
- **CA-29** (R-10) — Given the aliases are replaced from the panel, then new queries use them.
  *Covered by:* `› setAliasLeyes reemplaza el diccionario activo`.
- **CA-30** (R-11) — Given a query that is only a code alias (one or several words), then the
  code is promoted and the text is kept.
  *Covered by:* `interpretarQuery — alias de fuente_id › si la query es SOLO el alias (multi-palabra)…`, `› … (una palabra)…`.
- **CA-31** (R-11) — Given `codigo del proceso penal 2017`, then the longer alias wins.
  *Covered by:* `› el alias más largo gana…`.
- **CA-32** (R-11) — Given `codigo civil despues de 2020` or `codigo civil articulo 5`, then the
  alias text is kept as the query; given `codigo civil arrendamiento`, then `arrendamiento`
  remains the query.
  *Covered by:* `interpretarQuery — segunda pasada de soloAlias` (all five cases).

### Normalized key and semantic branch

- **CA-33** (R-12) — Given the same terms in a different order, with accents or repeated, then
  the key is the same; given only identifiers, dates or filler words, then the key is empty;
  given an alias, then it counts as an identifier.
  *Covered by:* `normalizarParaFeedback` (all six cases), `alias de leyes conocidas › normalizarParaFeedback trata el alias como identificador`.
- **CA-34** (R-13) — Given conceptual text and semantic search available, then the semantic
  branch applies; given a filter-only query or no pgvector, then it does not; given a quoted
  phrase, then it still applies.
  *Covered by:* `debeAplicarSemantica` (all five cases).
