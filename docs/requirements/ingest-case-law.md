# Ingesting case law

Rulings of the Supreme Court and the Courts of Appeal from the Judiciary's public case-law
database (BJN, `bjn.poderjudicial.gub.uy/BJNPUBLICA`): a 2008 JSF/Seam application with no API.
Each ruling comes with metadata curated by the Judiciary — importance, thesaurus descriptors and
a hand-written summary — so no AI summary is needed. Implementation:
`src/ingesta/sentencias/{bjn,bjn-core,bjn-parser,normalizar,core,reporte}.ts`.

Tests named below live in `src/__tests__/bjn-parser.test.ts` unless another file is given. The
parser tests run against real BJN pages under `src/__tests__/fixtures/bjn/`.

## Requirements

### Scraping

- **R-129 — The whole corpus, month by month.** `--sentencias` runs an empty selective search per
  month (1985 on) to list every ruling of that month, page by page (10 rows per page), and opens
  each ruling's record. The form's default checkboxes ("all types", "all importances") are
  always sent: a missing checkbox means unchecked and filters almost everything out.
- **R-130 — One request per second, one session.** Opening a record depends on server-side
  session state, so records are fetched sequentially, with a 1 s pause; requests retry up to
  three times with backoff. The conversation id can change between result pages and is
  re-read every time.
- **R-131 — Resumable, but the last two months stay open.** Progress is kept per month
  (`AAAAMM`). Completed months are skipped, except the current and the previous one (rulings are
  uploaded weeks late). `--solo-mes=AAAA-MM` and `--limite` narrow a run for debugging.
- **R-132 — A circuit breaker.** After 5 consecutive months with errors the run stops, so a broken
  site does not burn days of retries.
- **R-133 — Raw records.** Each record's HTML is stored as received under
  `bjn-<court-slug>-<number>-<year>[-int]`: interlocutory rulings carry `-int`, so a definitive
  and an interlocutory ruling with the same court and number get different ids. The court slug
  has no accents, ordinals or odd characters.
- **R-134 — January is small, and that is real.** About three rulings each January is the court
  recess, not a bug.

### Parsing and normalization

- **R-135 — The result grid.** The total, the conversation id and each row (date, type, number,
  court, procedure) are read from a grid page; an empty or result-less page gives total 0, no
  id and no rows.
- **R-136 — The record.** Every metadata field (number, court, importance, type, date, IUE,
  procedure, subjects), signatories and drafters, the hierarchical thesaurus descriptors
  (`DERECHO CIVIL->ARRENDAMIENTO->DESALOJO`), the summary and the full text are read; a page
  without metadata or text gives nothing. Ruling numbers are normalized (`numero/año`, the old
  `i` prefix of interlocutory rulings, `sede-numero` with leading zeros, alphabetic prefixes such
  as `SEF`); an unknown format is kept raw without a year. Dates `dd/MM/yyyy` become ISO.
- **R-137 — Rulings become searchable.** `--normalizar-sentencias` turns each record into a
  `sentencias` row whose search vector weighs the curated summary and descriptors (A), the
  procedure (B) and the text (C). It is incremental; `--full` reprocesses after a parser change.
- **R-138 — Normative citations link case law to legislation.** Citations in the ruling's text
  are extracted into `sentencias_citas`: laws with or without an article (`art.`, `arts.`,
  thousands dots), decrees `N/AAAA` including IMPO short years (`324/007` → 2007, `500/991` →
  1991, `85` → 1985, `12` → 2012; 100–899 is not a year), decree-laws (also written with spaces),
  codes (Civil, General del Proceso, del Proceso Penal, de la Niñez y Adolescencia, by name or
  abbreviation) and the Constitution. The extraction is conservative: implausible numbers (`ley
  5`, `ley 999.999`) are ignored, repeats are deduplicated (a citation with an article absorbs
  the same norm without it; two articles of the same law are two citations), order of
  appearance is kept, and each citation keeps its original text, at most 160 characters.
  Citations are regenerated in a transaction for each ruling.

## Acceptance criteria

### Scraping

- **CA-225** (R-131) — Given an old completed month, then it is skipped; the current and the
  previous month, even completed, are not; a month not completed is never skipped.
  *Covered by:* `debeSaltearPeriodo` (four cases).
- **CA-226** (R-131) — Given a year and a month, then the period is `yyyyMM`; February has 29 or
  28 days, December 31.
  *Covered by:* `periodoDe`, `ultimoDiaDelMes` (three cases).
- **CA-227** (R-132) — Given consecutive failing months below, at and above the maximum, then it
  goes on, stops and stops; zero errors never stops.
  *Covered by:* `debeAbortarPorErrores` (four cases).
- **CA-228** (R-133) — Given ruling 321/2011 (interlocutory), then its id ends in `-int`; a
  definitive one does not; the slug is clean; same court and number but different type give
  different ids; the old `i` prefix is kept.
  *Covered by:* `construirFuenteId` (five cases).
- **CA-229** (R-129, R-130) — Given the default checkboxes, then they are always sent; given a
  new conversation id on a result page, then it is used.
  *No test yet.*

### Parsing

- **CA-230** (R-135) — Given a full year's grid (3,888 results, 10 rows per page) and a small one
  (3 results), then totals and rows are parsed; the first row has the right date, type, number,
  court and procedure; an empty string or a page without results gives total 0.
  *Covered by:* `parsearGrilla` (five cases).
- **CA-231** (R-136) — Given a record, then all metadata, signatories and drafters, the thesaurus
  descriptor, the summary and the text are parsed; a page without them gives null.
  *Covered by:* `parsearFicha` (five cases).
- **CA-232** (R-136) — Given the known number formats, then they are normalized; an unknown one is
  kept raw without a year.
  *Covered by:* `normalizarNumero` (six cases).
- **CA-233** (R-136) — Given `dd/MM/yyyy`, then ISO; a non-matching or empty string, then null.
  *Covered by:* `fechaAIso` (three cases).

### Normalization and citations

- **CA-234** (R-138) — Given `artículo 64 de la ley 19.315`, `art.`/`arts.` with or without
  thousands dots, or `Ley Nº 18.331`, then the law (and article) is extracted.
  *Covered by:* `sentencias-core.test.ts › extraerCitas › extrae artículo + ley…`, `› reconoce abreviaturas…`, `› 'Ley Nº 18.331' sin artículo`.
- **CA-235** (R-138) — Given `decreto 324/007` or `decreto Nº 500/991`, then years 2007 and 1991;
  given short years, then they expand or are rejected as described.
  *Covered by:* `sentencias-core.test.ts › extraerCitas › 'decreto 324/007'…`, `› 'decreto Nº 500/991'…`; `expandirAnioCorto` (eight cases).
- **CA-236** (R-138) — Given `decreto-ley 14.219`, `decreto ley 14.219` or with a double space,
  then a decree-law, not also a law.
  *Covered by:* the three `decreto-ley` / `decreto ley` cases of `extraerCitas`.
- **CA-237** (R-138) — Given `art. 1595 del Código Civil`, `C.G.P.`, `C.P.P.`, the full code names,
  `art. 72 de la Constitución` or `Constitución de la República`, then the code or the
  Constitution, with the article when there is one.
  *Covered by:* the code and Constitution cases of `extraerCitas` (seven cases).
- **CA-238** (R-138) — Given the same norm with and without article, the same citation twice, or
  two articles of one law, then deduplication keeps one, one, and two; text without citations
  gives none; `ley 5` and `ley 999.999` give none.
  *Covered by:* `extraerCitas › misma ley citada con artículo y a secas…`, `› código citado con artículo y a secas…`, `› la misma cita repetida…`, `› dos artículos distintos…`, `› texto sin ninguna cita…`, `› números implausibles…`.
- **CA-239** (R-138) — Given several citations, then all of them in order of appearance, each with
  its original text, never over 160 characters.
  *Covered by:* `extraerCitas › texto con varias citas…`, `› citaTexto contiene el fragmento original…`, `› citaTexto nunca supera 160 caracteres…`.
- **CA-240** (R-137) — Given a record, then normalization writes the ruling and regenerates its
  citations; given an unchanged ruling, then incremental normalization skips it.
  *No test yet.*
