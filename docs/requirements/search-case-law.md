# Searching case law

`GET /api/buscar/sentencias?q=&sede=&importancia=&tipo=&page=&pageSize=` — rulings of the
Supreme Court and the Courts of Appeal from the Judiciary's public case-law database (BJN).
Full-text only (no semantic branch at query time). Implementation:
`src/api/buscar/sentencias.ts`, filters in `src/api/server-comun.ts`.

The query goes through the same interpreter as norms
([query-interpretation.md](query-interpretation.md)): dates, synonyms and typo correction apply.

Tests named below live in `src/__tests__/sentencias-api.int.test.ts` unless another file is given.

## Requirements

- **R-41 — `q` is required.** A missing or blank `q` answers 400.
- **R-42 — A norm identifier finds the rulings that cite it.** `ley 19.315` or a bare number
  (laws and decree-laws), or `decreto N/AAAA` with its year, is not searched as text: it returns
  the rulings that cite that norm (`modo: "citas"`), each with the cited article
  (`articulo_citado`) when there is one, ordered by curated importance (ALTA, MEDIA, BAJA) and
  then newest first.
- **R-43 — Text is searched AND first, then OR.** Over the curated summary and thesaurus
  descriptors (weight A), the procedure (B) and the text (C). The rank is multiplied by the
  importance the Judiciary assigned (ALTA × 1.15, BAJA × 0.9). Each hit has a highlighted
  fragment of up to two passages.
- **R-44 — Filters.** `sede` matches court names that contain the text, case-insensitive;
  `importancia` must be `ALTA`, `MEDIA` or `BAJA` and `tipo` `DEFINITIVA` or `INTERLOCUTORIA`
  (case-insensitive; any other value answers 400). Date ranges from the query filter the
  ruling date.
- **R-45 — Filters alone list rulings.** With no terms left, the matching rulings are listed
  newest first (`modo: "filtros"`).
- **R-46 — Same envelope as norm search.** `q`, `modo`, `filtros`, `sinonimos`,
  `correcciones`, `sugerencia`, pagination and `total`. `frase_exacta` is always `false`: there
  is no quoted-phrase fallback here.

## Acceptance criteria

- **CA-81** (R-41) — Given an empty `q`, then 400.
  *Covered by:* `GET /api/buscar/sentencias › q vacío → 400`.
- **CA-82** (R-43) — Given `arrendamiento`, then the ruling about it comes back with
  `modo: "and"`, a fragment and a rank.
  *Covered by:* `› ?q=arrendamiento → encuentra test-bjn-1, modo and, fragmento y rank presentes`.
- **CA-83** (R-42) — Given `ley 19315`, then `modo: "citas"` and the ruling that cites it, with
  `articulo_citado` 64.
  *Covered by:* `› ?q=ley 19315 → modo citas, devuelve test-bjn-1 con articulo_citado 64`.
- **CA-84** (R-42) — Given `decreto 324/007`, then `modo: "citas"` and the ruling that cites
  that decree.
  *Covered by (branch `test/cobertura-api`, not merged yet):* `api.sentencias-bordes.int.test.ts › ?q=decreto 324/007 → modo citas…`.
- **CA-85** (R-42) — Given several cited norms in one ruling, then the ruling appears once, and
  ALTA rulings come before MEDIA and BAJA.
  *No test yet.*
- **CA-86** (R-44) — Given `despido` with `importancia=ALTA`, then no results (the only match is
  BAJA); without the filter, then the ruling is found.
  *Covered by:* `› ?q=despido&importancia=ALTA → 0 resultados…`, `› ?q=despido sin filtro → encuentra test-bjn-2`.
- **CA-87** (R-44) — Given `importancia=banana` or an unknown `tipo`, then 400.
  *No test yet for the search endpoint* (the listing endpoint covers `importancia=banana`, see CA-125).
- **CA-88** (R-43) — Given terms that never appear together, then `modo: "or"`.
  *No test yet.*
- **CA-89** (R-45, R-44) — Given only a date range, then rulings in that range, newest first
  (`modo: "filtros"`); given `despido antes de 2019` or `después de 2020`, then only the rulings
  in that range.
  *Covered by (branch `test/cobertura-api`, not merged yet):* `api.sentencias-bordes.int.test.ts › ?q=después de 2020 (solo filtro de fecha…)`, `› ?q=despido antes de 2019…`, `› ?q=despido después de 2020…`.
- **CA-90** (R-43) — Given two equally relevant rulings, ALTA and BAJA, then the ALTA one ranks
  first.
  *No test yet.*

## Observed behavior to confirm

Behavior the code shows today that may not be intended. It stays as it is until the
maintainer decides; each one gets a characterization test first.

- **`decreto 242` without a year lists every ruling.** It is not a citation search (that needs
  the year), and the interpreter removes the decree number from the text, so no terms are left
  and the filter-only listing runs with no filter.
- **`totalPages` is 0 when there are no results**, while the norm and article searches answer 1.
