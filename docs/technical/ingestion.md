# Ingestion

The required behavior is in [`../requirements/`](../requirements/README.md) (`ingest-laws.md`,
`ingest-decrees.md`, `ingest-case-law.md`, `enrichment.md`, `daily-run.md`). This document is the
operator's view: commands, sources, quirks and conventions.

## Design decisions

1. **Raw first.** Every source is stored as received (JSON payload or HTML). Normalization is a
   separate, rerunnable step, so a parser fix never needs a re-scrape. The only transformation
   before storing is decoding IMPO's and BJN's ISO-8859-1 to UTF-8 and deriving the dedup key.
2. **Idempotent.** Every row has a natural key and is upserted; reruns never duplicate.
3. **Resumable.** Long jobs record their progress (`scraper_estado`, per-row `estado`) and pick up
   where they stopped. Failed rows are retried on the next run, so the pipeline heals itself.
4. **Never fatal for the optional.** A missing API key, a missing SMTP configuration or a missing
   pgvector skips that feature with a warning; the rest goes on.

## Commands

Run from the repository root: `npx tsx src/ingesta/index.ts <flags>`.

| Flags | What it does |
|---|---|
| `--backfill` | Parliament listing, 1985 → current year, resumable |
| `--backfill --solo-año=2025` | One year (always reprocessed) |
| `--diario` | Last 14 days of the listing, then decrees → texts → normalization → embeddings, and the daily mail |
| `--diario --solo-novedades` | Same, quiet: no mail when nothing is new, no decree scan (for intraday checks) |
| `--textos` | IMPO texts of laws that do not have one (`--limite=N` to cap) |
| `--textos-originales` | Original documents for `(*)` articles, annexes and treaties |
| `--decretos` | Enumerate IMPO decrees per year (`--solo-año`) |
| `--leyes-historicas` | Laws before 1985 from IMPO |
| `--constitucion` | The Constitution |
| `--normalizar` | Raw → `leyes` / `leyes_articulos`, incremental (`--full`, `--solo-vacios`, `--solo-anexos`) |
| `--resumenes` | Summaries and topics (`--limite`, `--minutos` to time-box) and their norm embeddings |
| `--embeddings` | Missing article embeddings |
| `--sentencias` | BJN case law by month (`--solo-mes=2020-06`, `--limite`) |
| `--normalizar-sentencias` | BJN records → `sentencias` + `sentencias_citas` (`--full`) |
| `--embeddings-sentencias` | Ruling chunk and summary embeddings |
| `--reporte-sentencias` | Progress report of the case-law backfill (mail) |
| `--sugerencias` | Mine reformulation pairs from the log (`--dias`, `--min-personas`, `--revisar` read-only) |
| `--sugerencias-llm` | Rewrites from a local Ollama model for unpaired failed queries (`--limite`, `--incluir-sin-ancla`) |

`--dry-run` works with the scrapers and the mining jobs: fetch and report, write nothing. Every
command runs the migrations first.

## Sources and their quirks

### Parliament — the law listing (1985 on)

`https://parlamento.gub.uy/transparencia/datos-abiertos/leyes-promulgadas/json?Fechadesde=&Fechahasta=`,
one request per year, no pagination. 1935–1984 return empty arrays.

- Every field is a **string**, even numeric ones (`Numero_de_Ley`, `Asunto`).
- `Asunto` comes wrapped in HTML (`<a href="…ficha-asunto/166897/…">166897</a>`); kept raw.
- `Fecha` is ISO (`2026-03-19`) or `DD-MM-YYYY HH:MM`.
- `Texto_Actualizado` (the IMPO link) is empty before ~1985: expected, not an error.
- At least one row has `Numero_de_Ley = "0"` (a 1997 pension law); its IMPO page is a stub.
- `Leyes_Referenciadas` / `Leyes_que_referencia` are **counts**, not lists.
- The response is either a bare array or `{ data: [...] }`.
- Since October 2026 the endpoint rejects (403) any non-browser User-Agent, so it is asked with a
  browser one. Before that, its firewall cut the HTTP/2 stream for any User-Agent containing
  `bot` — the general User-Agent must never contain it.

### IMPO — law texts, decrees, originals, historical laws, the Constitution

- The **updated** text (`Texto_Actualizado`) is used, not the original one, whose Parliament page
  redirects to a temporary URL per request.
- Pages for laws not yet released say "Acceso no válido": the norm is `sin_acceso` and retried.
- Missing decrees and historical laws land on the login page ("Ingreso - IMPO"); HTTP is always
  200, so existence is read from the `<title>`.
- Repealed or replaced articles appear as `(*)` with a `TEXTO ORIGINAL:` note linking to one of
  seven "original" bases (`leyes-originales`, `decretos-originales`, `decretos-leyes-originales`,
  `sentencias-tca-originales`, `leyes-especiales-originales`, `otras-normas-originales`,
  `resoluciones-originales`). The link is always used as found, never rebuilt from the number.
- Annexes (regulations, codes) and treaties live in separate documents. Three pieces must agree
  on how their paths are normalized — the SQL in `buscarPendientes()`
  (`textos-originales.ts`), `normalizarPathAnexo()` (`normalizar-core.ts`) and the `--solo-anexos`
  query — or a norm silently stays incomplete. A test checks the first two against each other.

### BJN — case law

A 2008 JSF/Seam application with no API; everything is a RichFaces AJAX `POST` to
`busquedaSelectiva.seam` with a `JSESSIONID` cookie. Three facts verified empirically make a plain
`fetch` client possible:

1. `javax.faces.ViewState` is the constant `"j_id1"` (no rotating CSRF token).
2. An empty selective search with a date range lists the whole corpus, so it is partitioned by
   month.
3. Opening a record is a row-selection `POST` (server-side session state) plus a `GET` of
   `hojaInsumo2.seam?cid=<conversation>`, so records are fetched **sequentially** in one session
   (1 per second; the full backfill takes 2.5–3 days).

Gotchas: the default-checked boxes must always be sent; January really has ~3 rulings (court
recess); the `cid` can change between result pages, so it is re-read every time; the current and
previous months are never skipped (uploads are weeks late).

## Network conventions

- Always `fetchWithTimeout()` (`src/comun/http.ts`, 30 s with `AbortController`); IMPO pages
  through `downloadHtml()`, which decodes the declared charset and retries.
- A descriptive User-Agent (`USER_AGENT` in `http.ts`), except for Parliament (see above).
- Retries: up to 3 with exponential backoff for network errors, 5xx and 429; a 4xx rejection is
  never retried.
- Pauses: 5 s between years in the Parliament backfill; IMPO texts and originals with 3 workers;
  decrees in windows of 8; BJN 1 request per second.
- Gemini free tier: one call every 6.5 s, at most 240 per run; a final 429 stops the run.

## Enrichment

- **Summaries** (`resumenes.ts`): Gemini `gemini-2.5-flash` by default, or a local Ollama model
  (`RESUMENES_PROVIDER=ollama`, `OLLAMA_MODEL`, default `qwen2.5:7b`). Structured JSON output
  with a summary and topics from the closed `RAMAS` list.
- **Embeddings** (`src/comun/embeddings/`): `Xenova/multilingual-e5-small` through
  transformers.js on CPU, 384 dimensions, `passage:` / `query:` prefixes. Batches are capped by
  `EMBED_BATCH` (default 16): onnxruntime keeps memory for every new `(batch, length)` shape and
  never frees it — an uncapped batch of 262 chunks once reached 4.1 GB of RSS.
