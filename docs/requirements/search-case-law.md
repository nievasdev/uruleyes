# Searching case law

`GET /api/buscar/sentencias?q=&sede=&importancia=&tipo=&page=&pageSize=` — rulings of the
Supreme Court and the Courts of Appeal from the Judiciary's public case-law database (BJN).
Full-text only (no semantic branch at query time). Implementation:
`src/api/buscar/case-law-search.ts`, filters in `src/api/ruling-filters.ts` (shared with the
ruling list, R-68).

The query goes through the same interpreter as norms
([query-interpretation.md](query-interpretation.md)): dates, synonyms and typo correction apply.

Tests named below live in `src/__tests__/case-law-search-api.int.test.ts` unless another file is
given.

## Requirements

- **R-41 — `q` is required.** A missing or blank `q` answers 400.
- **R-42 — A norm identifier finds the rulings that cite it.** `ley 19.315` or a bare number
  (laws and decree-laws), or `decreto N/AAAA` with its year, is not searched as text: it returns
  the rulings that cite that norm (`modo: "citas"`), each once with its lowest cited article
  (`articulo_citado`, null when it cites none), ordered by curated importance (ALTA, MEDIA,
  BAJA) and then newest first.
- **R-43 — Text is searched AND first, then OR.** Over the curated summary and thesaurus
  descriptors (weight A), the procedure (B) and the text (C). The rank is multiplied by the
  importance the Judiciary assigned (ALTA × 1.15, BAJA × 0.9). Each hit has a highlighted
  fragment of up to two passages.
- **R-44 — Filters.** `sede` matches court names that contain the text, case-insensitive, with
  `%` and `_` taken literally; `importancia` must be `ALTA`, `MEDIA` or `BAJA` and `tipo`
  `DEFINITIVA` or `INTERLOCUTORIA` (case-insensitive; any other value answers 400). Date ranges
  from the query filter the ruling date, in every mode.
- **R-45 — Filters alone list rulings.** With no terms left, the matching rulings are listed
  newest first (`modo: "filtros"`).
- **R-46 — Same envelope as norm search.** `q`, `modo`, `filtros`, `sinonimos`,
  `correcciones`, `sugerencia`, pagination and `total`. `frase_exacta` is always `false`: there
  is no quoted-phrase fallback here. An empty result is one empty page (`totalPages: 1`).

## Acceptance criteria

- **CA-81** (R-41) — Given an empty `q`, then 400.
  *Covered by:* `the query › answers 400 without q, and stops there`.
- **CA-82** (R-43) — Given `arrendamiento`, then the ruling about it comes back with
  `modo: "and"`, a fragment and a rank.
  *Covered by:* `text is searched AND first, then OR › finds the ruling with every term, with a highlighted fragment`.
- **CA-83** (R-42) — Given `ley 19315`, then `modo: "citas"` and the ruling that cites it, with
  `articulo_citado` 64.
  *Covered by:* `a norm identifier finds the rulings that cite it › gives the lowest cited article of each ruling, or null`, `› reads a bare number as a law`, `› finds a decree-law by its number`.
- **CA-84** (R-42) — Given `decreto 324/007`, then `modo: "citas"` and the ruling that cites
  that decree.
  *Covered by:* `› finds a decree by its number and year`, `› does not take a decree with another year`.
- **CA-85** (R-42) — Given several cited norms in one ruling, then the ruling appears once, and
  ALTA rulings come before MEDIA and BAJA.
  *Covered by:* `› lists each citing ruling once, by importance and then newest first`.
- **CA-86** (R-44) — Given `despido` with `importancia=ALTA`, then no results (the only match is
  BAJA); without the filter, then the ruling is found.
  *Covered by:* `the filters › filters by importance, in any case`, `› filters by type, in any case`, `› filters by court, by containment and in any case`, `› takes % in the court literally`.
- **CA-87** (R-44) — Given `importancia=banana` or an unknown `tipo`, then 400.
  *Covered by:* `invalid filters › answers 400 for an unknown importance, and stops there`, `› answers 400 for an unknown type, and stops there`.
- **CA-88** (R-43) — Given terms that never appear together, then `modo: "or"`.
  *Covered by:* `› falls back to OR when no ruling has every term`, `› stays in AND with nothing found when there is no OR to try`.
- **CA-89** (R-45, R-44) — Given only a date range, then rulings in that range, newest first
  (`modo: "filtros"`); given `despido antes de 2019` or `después de 2020`, then only the rulings
  in that range.
  *Covered by:* `filters alone list rulings › lists the rulings in the date range, newest first`, `the filters › keeps the rulings after the year of 'después de'`, `› keeps the rulings before the year of 'antes de'`.
- **CA-90** (R-43) — Given two equally relevant rulings, ALTA and BAJA, then the ALTA one ranks
  first.
  *Covered by:* `› ranks equally relevant rulings by importance: ALTA × 1.15, MEDIA × 1, BAJA × 0.9`.

## Observed behavior to confirm

Behavior the code shows today that may not be intended. It stays as it is until the
maintainer decides; each one gets a characterization test first.

- **`decreto 242` without a year lists every ruling.** It is not a citation search (that needs
  the year), and the interpreter removes the decree number from the text, so no terms are left
  and the filter-only listing runs with no filter.
  *Pinned by:* `filters alone list rulings › lists every ruling for a decree without a year`.
