# Ingesting decrees

Executive decrees are in no open dataset (Parliament only lists laws), so they are
**enumerated** from IMPO, which serves each one with its full text inline at
`impo.com.uy/bases/decretos/<number>-<year>`. Numbering restarts at 1 every year (about 350–400 a
year). Implementation: `src/ingesta/decretos.ts`; normalization reuses the law pipeline
(`src/ingesta/normalizar.ts`).

Tests named below live in `src/__tests__/decretos.test.ts` unless another file is given.

## Requirements

- **R-123 — Enumerate by number, per year.** `--decretos` walks numbers 1, 2, 3… of each year from
  1985, eight at a time, and stops the year after 20 consecutive misses (tolerating single
  unpublished decrees). Existence is read from the page title: a real decree says "Decreto N…";
  a missing one lands on IMPO's login page ("Ingreso - IMPO"). IMPO always answers 200.
- **R-124 — Raw and idempotent.** Each decree page is stored as received (ISO-8859-1 decoded to
  UTF-8) under `impo-decreto-<number>-<year>`, with its own status; reruns update.
- **R-125 — Resumable, but never blind to new decrees.** Completed years are skipped, and within a
  year completed numbers are skipped. The current year is never skipped, and in January the
  previous year is not skipped either (December decrees are published late); `--solo-año`
  always reprocesses a year; `--dry-run` writes nothing.
- **R-126 — Decrees become norms.** Normalization brings every completed decree into `leyes` as
  `tipo_norma = 'decreto'` with its year (`anio_norma`), and its articles into
  `leyes_articulos`, so all searches find them.
- **R-127 — New decrees arrive every day.** The full daily run (not the intraday checks) scans
  the current year's decrees before fetching texts and normalizing.
- **R-128 — Decree identifiers are exact.** See R-04: a decree is found by number and year,
  never fuzzily.

## Acceptance criteria

- **CA-217** (R-125) — Given a year not completed, then it is never skipped.
  *Covered by:* `debeSaltearAño › no completado → nunca se saltea`.
- **CA-218** (R-125) — Given a past completed year, then it is skipped; the current year, even
  completed, is not.
  *Covered by:* `› año pasado completado → se saltea`, `› año EN CURSO completado → nunca se saltea`.
- **CA-219** (R-125) — Given the previous year completed, then in January it is not skipped and
  in any other month it is; two years back, it is skipped even in January.
  *Covered by:* `› año anterior completado, en enero → no se saltea…`, `› año anterior completado, fuera de enero → se saltea normalmente`, `› dos años atrás completado, en enero → se saltea…`.
- **CA-220** (R-123) — Given a page titled "Ingreso - IMPO", then the decree does not exist; given
  "Decreto N…", then it does.
  *No test yet.*
- **CA-221** (R-123) — Given 20 consecutive misses, then the year stops; given a single gap, then
  it goes on.
  *No test yet.*
- **CA-222** (R-124) — Given the same decree twice, then one row.
  *No test yet.*
- **CA-223** (R-126) — Given a completed decree, then normalization creates a `decreto` norm with
  its year and articles.
  *No test yet.*
- **CA-224** (R-127, R-128) — Given `decreto 86/2025` in a search, then the normalized decree is
  found exactly.
  *Covered by:* `api.int.test.ts › GET /api/buscar/leyes?q=decreto 86/2025 → filtro exacto por numero_decreto + anio_decreto`.
