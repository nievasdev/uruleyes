# Reading norms, case law and raw data

Read-only endpoints that are not searches: the norm and ruling pages of the frontend, and
paginated access to the raw scraped tables. Implementation: `src/api/leyes.ts`,
`src/api/rulings.ts`, `src/api/raw.ts`, `src/api/eventos.ts` (`/health`).

Pagination everywhere: `page` (default 1) and `pageSize` (default 20, at most 100), answered
with `data`, `page`, `pageSize`, `total`, `totalPages`.

Tests named below live in `src/__tests__/api.int.test.ts` unless another file is given.

## Requirements

- **R-63 — Health check.** `GET /health` answers 200 `{ "ok": true }`.
- **R-64 — Norm list.** `GET /api/leyes` lists normalized norms, highest law number first, with
  their metadata (number, type, year, title, summary, topics, dates, signatories, access, repeal
  status) and `texto_length` instead of the full text.
- **R-65 — Norm page.** `GET /api/leyes/:fuenteId` returns the norm with its full text and its
  articles in order (`ordinal`, `numero`, `texto`, `notas`, `origen_texto`, `derogado_por`);
  404 if it is not normalized.
- **R-66 — Norm pages are cached.** A norm page is kept in memory for 5 minutes
  (`CACHE_LEY_TTL_MS`) and sent with `Cache-Control: public, max-age=300`; the response says
  `X-Cache: MISS` the first time and `HIT` afterwards.
- **R-67 — Rulings that cite a norm.** `GET /api/leyes/:fuenteId/sentencias` returns up to 50
  rulings that cite the norm (laws and decree-laws by number; decrees by number and year), each
  once, with the cited article, ordered by curated importance and then newest — the order is
  applied before the cut, so heavily cited norms keep their ALTA rulings. 404 if the norm does
  not exist.
- **R-68 — Ruling list.** `GET /api/sentencias` lists rulings newest first (on the same date, the
  one stored later first; undated ones last), without the text but with `texto_length`,
  filterable by `sede`, `importancia`, `tipo` (as in R-44) and `anio` (read as the integer it
  starts with; anything else answers 400). An empty result is one empty page (`totalPages` 1).
- **R-69 — Ruling page.** `GET /api/sentencias/:fuenteId` returns the ruling with its full text
  and its normative citations in the order they were stored, without the internal search vector
  nor the embedding; 404 if it does not exist. Browsers and the CDN may keep it for five minutes
  (`Cache-Control`); unlike norm pages, the API keeps no copy in memory.
- **R-70 — Raw Parliament rows.** `GET /api/raw/parlamento-leyes-promulgadas` returns the
  scraped rows unchanged (`payload` as received), newest year first.
- **R-71 — Raw IMPO texts.** `GET /api/raw/impo-textos-leyes` lists the scraped law texts
  without the HTML (it can weigh tens of KB) but with `html_length`;
  `GET /api/raw/impo-textos-leyes/:fuenteId` returns one with its full HTML, or 404.
- **R-72 — Heavy reads are bounded.** Norm pages and ruling reads have an in-flight cap
  (`MAX_INFLIGHT_LEY`, default 200, and the ruling cap): over it they answer 503 with
  `Retry-After` instead of queuing (see [api-protection.md](api-protection.md)).

## Acceptance criteria

- **CA-121** (R-63) — Given `GET /health`, then 200 `{ ok: true }`.
  *Covered by:* `GET /health → 200 { ok: true }`.
- **CA-122** (R-64) — Given `GET /api/leyes`, then norms by law number descending (those without a
  number last), without `texto_completo` but with `texto_length`, in the pagination envelope.
  *Covered by:* `laws-api.int.test.ts › GET /api/leyes` (three cases).
- **CA-123** (R-65, R-66, R-72) — Given an existing norm, then 200 with its full text and its
  articles in order, `X-Cache: MISS` and then `HIT`, both cacheable for five minutes; given an
  unknown one, then 404; given `MAX_INFLIGHT_LEY=0`, then 503.
  *Covered by:* `laws-api.int.test.ts › GET /api/leyes/:fuenteId` (three cases);
  `laws-api-load-shedding.int.test.ts › answers 503 for an existing norm when the in-flight cap is zero`.
- **CA-124** (R-68) — Given `GET /api/sentencias`, then a paginated envelope, newest first (the
  later one first on the same date, undated last), without text but with `texto_length`,
  skipping the earlier pages; given no match, then one empty page; given a database failure,
  then a generic 500.
  *Covered by:* `rulings-api.int.test.ts › GET /api/sentencias: the list` (five cases).
- **CA-125** (R-68) — Given `importancia=banana`, then 400 naming the valid values.
  *Covered by:* `rulings-api.int.test.ts › answers 400 for an unknown importance, and stops there`.
- **CA-126** (R-68) — Given `importancia=alta`, `tipo=INTERLOCUTORIA`, `anio=2020`, `anio=2021abc`
  or `sede=APELACIONES`, then only the matching rulings (`importancia` in any case, `sede`
  case-insensitive by containment); the filters combine and the filtered list paginates.
  *Covered by:* `rulings-api.int.test.ts › GET /api/sentencias: the filters` (seven cases).
- **CA-127** (R-68) — Given `anio=abc` or `tipo=xxx`, then 400 with its message.
  *Covered by:* `rulings-api.int.test.ts › answers 400 for a year that is not a number, and stops there`, `› answers 400 for an unknown type, and stops there`.
- **CA-128** (R-69) — Given an existing ruling, then 200 with the full text and its two
  citations in stored order, without `tsv` nor `embedding`; given an unknown one, then 404;
  given a database failure, then a generic 500.
  *Covered by:* `rulings-api.int.test.ts › GET /api/sentencias/:fuenteId: a ruling's page` (four cases).
- **CA-129** (R-67) — Given a cited law, then `{ fuenteId, total, data }` with the rulings citing it
  as a law or a decree-law, each once with the cited article, by importance and then newest; a
  law that has a year is still matched as a law; given an unknown norm, then 404; given a database
  failure, then a generic 500.
  *Covered by:* `laws-api.int.test.ts › GET /api/leyes/:fuenteId/sentencias` (seven cases).
- **CA-130** (R-67) — Given a decree, then citations are matched by number and year, not by
  number alone nor as a law; given a norm cited more than 50 times, then the ALTA rulings are kept.
  *Decree case covered by:* `laws-api.int.test.ts › matches a decree by number and year…`. *More than
  50 citations: no test yet.*

## Observed behavior to confirm

- **A decree without a year is matched as a law.** `GET /api/leyes/:fuenteId/sentencias` for a
  decree whose `anio_norma` is null looks for citations of laws and decree-laws with its number.
  Pinned as it is by `laws-api.int.test.ts › matches a decree without a year by its number…`.
- **CA-131** (R-70) — Given `GET /api/raw/parlamento-leyes-promulgadas`, then the rows newest year
  first and then newest row first, the payload exactly as scraped, and the pagination envelope
  skipping the rows of earlier pages.
  *Covered by:* `raw-api.int.test.ts › GET /api/raw/parlamento-leyes-promulgadas` (three cases).
- **CA-132** (R-71) — Given `GET /api/raw/impo-textos-leyes`, then rows newest first without `html`
  but with `html_length`, and the pagination envelope.
  *Covered by:* `raw-api.int.test.ts › GET /api/raw/impo-textos-leyes` (two cases).
- **CA-133** (R-71) — Given `GET /api/raw/impo-textos-leyes/:fuenteId`, then the full HTML;
  given a law whose text was not scraped, then 404.
  *Covered by:* `raw-api.int.test.ts › GET /api/raw/impo-textos-leyes/:fuenteId` (two cases).
- **CA-134** (R-69) — Given a ruling page, then `Cache-Control: public, max-age=300`.
  *Covered by:* `rulings-api.int.test.ts › lets browsers and the CDN keep it for five minutes`.
- **CA-135** (R-72) — Given more concurrent norm-page requests than the cap, then the excess
  answers 503 with `Retry-After`.
  *Covered by the limiter itself:* `middleware.test.ts › crearLimitador` (see CA-165). *Wiring on
  this route: no test yet.*
- **CA-136** (R-64) — Given `pageSize=500`, then it is capped at 100; given a page or page size of
  zero, negative or not a number, then the documented fallbacks; an empty result is one page.
  *Covered by:* `pagination.test.ts` (sixteen cases).
