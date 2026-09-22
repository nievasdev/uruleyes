# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What Uruleyes is

A lawyer-facing search engine over Uruguayan legislation: it scrapes the open
"Leyes Promulgadas" dataset (parlamento.gub.uy) plus law texts and decretos (impo.com.uy),
normalizes and enriches them (plain-language summaries, topic tags, embeddings), and serves
search through a web API.

This repo is the **backend only**: scraper + normalizer + enrichment (Gemini/local summaries,
local embeddings) + a read-only Express API — a single project, one `package.json`, one
`tsconfig.json`, no subdirectory boundary. The frontend SPA (Preact + Vite) lives in a
separate repo, `uruleyes-frontend`, deployed independently on Vercel.

## How the pieces connect

Backend and frontend are deliberately decoupled, in separate repos, and deploy independently:
this repo runs on a dedicated server (see `docs/ANALISIS-SERVIDOR.md`), the frontend deploys
to Vercel. They share **no code and no process** — only an HTTP boundary:

```
parlamento.gub.uy / impo.com.uy
        │  (scrape)
        ▼
   src/  ──►  PostgreSQL  ──►  src/server.ts (Express API, port 4000)
        ▲                                       │  HTTPS (JSON, via Cloudflare Tunnel)
        │ Gemini API, local e5 embeddings       ▼
   (enrichment)                       uruleyes-frontend (Preact SPA, on Vercel)
```

- The frontend never touches PostgreSQL directly — it consumes this backend's Express API over
  HTTP. The contract is the `VITE_API_URL` env var on the frontend side, pointing at this API's
  public URL. CORS is gated by `CORS_ORIGIN` in `.env`/`.env.prod` (must include the frontend's
  deployed origin).
- The data pipeline (raw scrape → normalize → summarize → embed) is exposed via `/api/raw/*`,
  `/api/leyes*`, and `/api/buscar/*`. See the Architecture / API server sections below for the
  full pipeline, search architecture, and endpoint reference the frontend consumes.

## Running locally

```bash
npm install
cp .env.example .env        # then edit DATABASE_URL with real credentials

npx tsx src/ingesta/index.ts --backfill                    # backfill 1985 -> current year, resumable
npx tsx src/ingesta/index.ts --backfill --solo-año=2025    # single year (debug / retry an errored year)
npx tsx src/ingesta/index.ts --backfill --dry-run          # fetch only, no DB writes
npx tsx src/ingesta/index.ts --diario                      # 14-day sliding window, for cron; chains --textos at the end
npx tsx src/ingesta/index.ts --diario --solo-novedades     # same, but skip the email if no new laws found
npx tsx src/ingesta/index.ts --textos                      # fetch law texts from IMPO for laws missing them
npx tsx src/ingesta/index.ts --textos --limite=10          # cap how many texts to fetch (debug)
npx tsx src/ingesta/index.ts --decretos                    # scrape decretos from IMPO (enumerated, 1985->current, resumable)
npx tsx src/ingesta/index.ts --decretos --solo-año=2025    # single year (debug / retry an errored year)
npx tsx src/ingesta/index.ts --decretos --dry-run          # fetch only, no DB writes
npx tsx src/ingesta/index.ts --normalizar                  # parse raw HTML -> leyes + leyes_articulos (incremental)
npx tsx src/ingesta/index.ts --normalizar --full           # reprocess everything (e.g. after a parser change)
npx tsx src/ingesta/index.ts --resumenes                   # Gemini: plain-language resumen + temas per law (needs GEMINI_API_KEY)
npx tsx src/ingesta/index.ts --resumenes --limite=20       # cap how many laws to summarize (debug / test the key)
npx tsx src/ingesta/index.ts --embeddings                  # compute missing article embeddings (local model, resumable)
npx tsx src/ingesta/index.ts --sentencias                  # scrape jurisprudencia from BJN (month-partitioned, resumable, ~2.5-3 days full)
npx tsx src/ingesta/index.ts --sentencias --solo-mes=2020-06 --limite=5   # single month / cap fichas (debug)
npx tsx src/ingesta/index.ts --normalizar-sentencias       # parse raw BJN fichas -> sentencias + sentencias_citas (incremental; --full reprocesses)
npx tsx src/ingesta/index.ts --embeddings-sentencias       # chunked sentencia embeddings (local model, resumable)
npx tsx src/ingesta/index.ts --sugerencias                 # mine query-reformulation suggestions from the search log (real pairs)
npx tsx src/ingesta/index.ts --sugerencias --dias=90 --min-personas=3   # narrower window / higher threshold
npx tsx src/ingesta/index.ts --sugerencias --dry-run       # mine only, log candidates, write nothing
npx tsx src/ingesta/index.ts --sugerencias --revisar       # read-only: pending suggestions + evidence, and the approved count (moderation happens in the panel)
npx tsx src/ingesta/index.ts --sugerencias-llm             # for failed queries with no real pair, ask a local Ollama model for rewrites
npx tsx src/ingesta/index.ts --sugerencias-llm --limite=20 --dry-run   # cap how many failed queries to try (debug)

npx tsx src/api/main.ts                                 # Express API on PORT (default 4000)

# npm shortcuts: npm run backfill | npm run dry-run | npm run diario | npm run textos | npm run decretos | npm run normalizar | npm run serve
```

To run the frontend against this API locally, clone `uruleyes-frontend` separately and point
its `VITE_API_URL` at `http://localhost:4000`.

## Testing, lint & typecheck

```bash
./test-all.sh           # or: npm test  — typecheck + lint + unit
./test-all.sh --quick   # unit tests only (skip typecheck/lint)
./test-all.sh --int     # + API integration tests (uses TEST_DATABASE_URL, else boots an ephemeral PG)
./test-all.sh --load    # + load tests (need the API running; see loadtest/)
./test-all.sh --cobertura  # replaces unit+integration with combined v8 coverage (implies --int); npm run test:cobertura
```

Or directly: `npm run {typecheck,lint,test:unit}`. Test runner is **Vitest**; ESLint flat
config. Unit tests live in `src/__tests__/*.test.ts` (pure functions, no DB); integration tests
(`*.int.test.ts`) hit the real API via `supertest` against a Postgres provided by
`scripts/con-pg-efimero.sh` (`npm run test:unit:watch`, `npm run test:integracion`, `npm run
test:integracion:efimero` are the underlying scripts driven by `test-all.sh`; the top-level
`npm test`/`test:quick`/`test:int`/`test:load`/`test:all` just delegate to it). `server.ts`
exposes `crearApp()`/`iniciarServidor()` and only `listen()`s when run as the entry point, so
tests import the app without opening a port. They run against a real Postgres —
`scripts/con-pg-efimero.sh` boots a throwaway cluster via `initdb` (no Docker/privileges), so
`npm run test:integracion:efimero` (or `./test-all.sh --int`) just works. Tables are created
automatically (`CREATE TABLE IF NOT EXISTS`) by `src/migrations.ts` on every run — no separate
migration step needed. Migrations also create the `unaccent` extension and a custom
`spanish_unaccent` text search configuration (unaccent + spanish_stem) used by all `tsv`
columns and search queries, so accent-less input ("indemnizacion", "genero") matches accented
text; if a `tsv` column predates the config, it is dropped and rebuilt automatically
(idempotent, ~8s over the full corpus). They also create `pg_trgm` + `fuzzystrmatch` and the
`busqueda_vocabulario` table (corpus words, unaccented, length 4-30, refreshed incrementally at
the end of each `--normalizar`), used for typo correction: query tokens that don't exist in the
corpus vocabulary get the closest word by trigram similarity (threshold 0.3), tie-broken by
dmetaphone phonetic equality → levenshtein → similarity → length ("despdio"→despido,
"jenero"→genero, "coletiva"→colectiva). Corrected tokens re-enter the synonym map;
corrections are reported in the `correcciones` response field ("¿quisiste decir…?").
Identifiers (ley numbers) are extracted before this step and are never fuzzy-matched.

**Regla de pureza del suite unit**: los módulos puros (`normalizar-core.ts`, `utils.ts`,
`ranking.ts`, etc.) no tocan la base — `db.ts` solo puede entrar en juego desde los
`*.int.test.ts`. Se hace cumplir con `src/__tests__/pureza-unit.test.ts`, que recorre
recursivamente los imports de cada test unitario y falla si alguno llega a `db.ts` (excepto
si el propio test lo mockea con `vi.mock("../db", ...)`, patrón usado en `decretos.test.ts`).
Motivo: `db.ts` corre `dotenv.config()` y tira error si no encuentra `DATABASE_URL` al
cargarse, y el CI corre sin Postgres — un import de más rompe el suite unit COMPLETO (así se
rompió una vez: `normalizar.test.ts` importaba `normalizar.ts`, que importaba `db.ts`).
Localmente no se nota porque `.env` sí tiene `DATABASE_URL` seteada. Además hay dos hooks
versionados en `.githooks/`: `pre-commit` corre `./test-all.sh` (rápido) antes de cada commit, y
`pre-push` corre `./test-all.sh --int` (suma integración, ~13s) más `npm ci --dry-run` (lockfile
en sync) y un `docker build` de la imagen del API (confirma que el Dockerfile compila, ~18s en
total) antes de cada push — el chequeo de Docker se saltea solo si el daemon no está disponible.
La imagen `uruleyes-prepush:latest` queda en disco a propósito: sostiene la cache de capas, y
borrarla hace que el próximo push pague un rebuild completo (2m15s medidos, contra 0,2s). Ambos se
activan en un clon nuevo con `git config core.hooksPath .githooks` y se saltean puntualmente con
`--no-verify` (`git commit --no-verify` / `git push --no-verify`). Ver `docs/MEJORAS.md` para el
detalle completo de code review y el roadmap pendiente.

## Architecture

```
src/
  index.ts       entry point: parses --backfill/--diario/--dry-run/--solo-año, runs migrations, dispatches
  db.ts          pg Pool, reads DATABASE_URL from .env
  migrations.ts  idempotent CREATE TABLE IF NOT EXISTS for both tables
  scraper.ts     descargarRango(desde, hasta) — fetch + retry/backoff against the Parlamento endpoint
  backfill.ts    year-by-year loop (1985..current), resumable via scraper_estado, idempotent upserts
  diario.ts      14-day sliding window, upsert with xmax=0 trick to report nuevas vs existentes
  textos.ts      IMPO law-text scraper: fetches Texto_Actualizado HTML for laws missing it (chained after --diario)
  decretos.ts    IMPO decreto scraper: enumerates decretos by number per year (no listing endpoint exists), stores raw HTML
  resumenes.ts   Gemini (gemini-2.5-flash, free tier): plain-language resumen + controlled-vocab temas per law, batch/resumable
  normalizar.ts  parses IMPO HTML (cheerio) into `leyes` + `leyes_articulos` (chained after --textos in --diario)
  mailer.ts      enviarMail() — SMTP daily summary email for --diario (nodemailer)
  utils.ts       fetchConTimeout, extraerFuenteId, dormir, USER_AGENT
  busqueda.ts    deterministic query interpreter: ley-number/date pre-parser + synonym expansion (no AI)
  embeddings.ts  local embedding model (multilingual-e5-small, 384d): --embeddings (articles) + generarEmbeddingsLeyes (law summaries)
  server.ts      Express API server (read-only, paginated access to the raw table)
legacy/          earlier exploratory single-file scripts + captured run outputs (reference only)
```

### Design decisions

1. **Raw storage first**: rows are stored as-is (`payload JSONB`) in
   `raw_parlamento_leyes_promulgadas`, not normalized. Normalization to a final schema happens
   later once we have empirical data on the shapes that occur. The *only* transformation
   applied before storage is deriving `fuente_id` (format `parlamento-ley-<Numero_de_Ley>`) via
   `extraerFuenteId()` in `utils.ts` — needed as the dedup key.
2. **One request per year for backfill**: the endpoint
   (`https://parlamento.gub.uy/transparencia/datos-abiertos/leyes-promulgadas/json`, see
   `ENDPOINT` in `scraper.ts`) takes `Fechadesde`/`Fechahasta` and has no implicit pagination.
   Backfill starts at `AÑO_INICIO = 1985` (1935-1984 return empty arrays — confirmed
   empirically, see `legacy/output4.txt`).
3. **Resumable**: `scraper_estado` (PK `(scraper_nombre, año)`, `estado` ∈
   `pendiente|completado|error`) tracks per-year progress. `backfill()` skips years already
   `completado` unless `--solo-año` is passed (which always reprocesses).
4. **Idempotent**: `fuente_id` is `UNIQUE` with `ON CONFLICT ... DO UPDATE` in both
   `backfill.ts` and `diario.ts` — re-running never duplicates rows.
5. **Dry-run via `--dry-run`**: fetches and logs but writes nothing.
6. **Diario mode**: `diario.ts` queries the last `VENTANA_DIAS = 14` days (overlap to catch
   late-published laws) and uses `RETURNING (xmax = 0) AS es_nueva` to report how many rows
   were genuinely new vs. already-existing updates.
7. **Daily email summary**: after each `--diario` run (not in `--dry-run`), `mailer.ts` sends
   a plain-text summary email via SMTP (nodemailer) — sent every day regardless of whether
   new laws were found, listing any new laws (`Numero_de_Ley`, `Fecha`, `Titulo`) when
   `nuevas > 0`. Configured via `SMTP_HOST`/`SMTP_PORT`/`SMTP_USER`/`SMTP_PASS`/`MAIL_FROM`/
   `MAIL_TO` in `.env`; if any are missing, the send is skipped with a warning (never fatal).
8. **`--solo-novedades`**: with `--diario`, skips the email entirely if `nuevas === 0` —
   used for frequent intraday cron checks that should stay silent unless something new
   was published. The cron (configured in the user's crontab, `TZ=America/Montevideo`)
   runs a full daily summary at 7am and silent `--solo-novedades` checks every 2h
   (9-19) for near-real-time detection. Logs go to `~/.local/share/uruleyes-scraper.log`.

9. **Law texts from IMPO** (`textos.ts`): for each law in `raw_parlamento_leyes_promulgadas`
   without a `completado` row in `raw_impo_textos_leyes`, fetches the `Texto_Actualizado`
   URL (impo.com.uy, the *updated* text reflecting later amendments — chosen over
   `Texto_Original`, whose parlamento.gub.uy page redirects to a per-request temporary
   infolegislativa URL and is therefore not stable) and stores the **raw HTML** (decoded
   from ISO-8859-1 to UTF-8 — the only transformation). Same key (`fuente_id`), upsert,
   per-row `estado` (`completado|error`); error rows are retried on the next run, so the
   chain self-heals. Runs with `CONCURRENCIA = 3` parallel workers. Invoked standalone
   via `--textos` (bulk) and chained automatically after every non-dry-run `--diario`,
   so the daily cron also picks up texts for newly promulgated laws.

9b. **Decretos from IMPO** (`decretos.ts`): the executive's decretos are NOT in any
    open dataset (Parlamento only promulgates leyes), so there is no JSON listing to
    iterate — they must be **enumerated**. IMPO serves them at
    `impo.com.uy/bases/decretos/<numero>-<año>` with the full text **inline** (unlike
    leyes, where the text lives behind a separate `Texto_Actualizado` URL). Numbering
    restarts at 1 each year (~350-400/year; decreto 86 of 2025 → `86-2025`). Existence
    is detected by `<title>`: a real decreto has "Decreto N…", a missing/unreleased one
    falls back to IMPO's login page ("Ingreso - IMPO") — the HTTP is always 200. The
    scraper walks numbers 1,2,3… in concurrent windows (`VENTANA = 8`) until it hits
    `MAX_HUECOS = 20` consecutive misses, then stops the year (tolerates gaps from
    individual unreleased decretos). Raw HTML stored as-is (ISO-8859-1 → UTF-8) in
    `raw_impo_decretos` (key `impo-decreto-<n>-<año>`), upsert, per-row `estado`
    (`completado|error`). Resumable via `scraper_estado` (scraper_nombre `decretos`):
    years marked `completado` are skipped unless `--solo-año` is passed; within a year,
    numbers already `completado` are skipped on resume. NOT yet normalized or chained
    into `--diario` — raw storage first, per design decision 1. **Next step:** normalize
    `raw_impo_decretos` into `decretos`/`decretos_articulos` (reuse the cheerio parser),
    add embeddings + a search endpoint.

9b2. **Jurisprudencia from the BJN** (`sentencias-bjn.ts` + `bjn-parser.ts`, `--sentencias`):
    sentencias of the SCJ and Tribunales de Apelaciones from the Base de Jurisprudencia
    Nacional Pública (bjn.poderjudicial.gub.uy/BJNPUBLICA) — a 2008 JSF/Seam app with NO
    API. Everything is a RichFaces AJAX POST against `busquedaSelectiva.seam` with a
    JSESSIONID cookie; three empirically-verified facts make plain `fetch` viable:
    (1) `javax.faces.ViewState` is the CONSTANT `"j_id1"` (no rotating CSRF token);
    (2) a selective search with NO text and a date range enumerates the whole corpus →
    partitioned by month (`periodo = year*100+month` in `scraper_estado`,
    scraper_nombre `sentencias-bjn`); (3) opening a ficha is a row-select POST (server-side
    session state) + GET `hojaInsumo2.seam?cid=<seam conversation>` — hence detail fetching
    is SEQUENTIAL within a session (1 req/s, full backfill ~2.5-3 days). GOTCHAS: the form's
    default-checked checkboxes ("todos los tipos", "todas las importancias") must ALWAYS be
    sent (an absent checkbox = unchecked and filters almost everything out); January months
    yield ~3 sentencias and that's REAL (feria judicial), not a bug; the `cid` can change
    between result pages (always re-extract). The ficha HTML is stored raw in
    `raw_bjn_sentencias` (fuente_id `bjn-<sede-slug>-<numero>-<anio>[-int]`); it carries
    metadata CURATED by the PJ's Departamento de Jurisprudencia: número/sede/importancia
    (ALTA|MEDIA|BAJA)/tipo/fecha/IUE/procedimiento/materias, firmantes/redactores,
    hierarchical thesaurus descriptores ("DERECHO CIVIL->ARRENDAMIENTO->DESALOJO") and a
    human-written resumen — so NO LLM summarization stage is needed for sentencias.
    Pure parsers live in `bjn-parser.ts` with real HTML fixtures under
    `__tests__/fixtures/bjn/`. The current and previous month are never skipped when
    resuming (sentencias are uploaded weeks late).

9b3. **Sentencia normalization + citas** (`normalizar-sentencias.ts` + `sentencias-core.ts`,
    `--normalizar-sentencias`): parses raw fichas into `sentencias` (own table, own tsv:
    curated resumen+descriptores weight A, procedimiento B, texto C) and extracts
    normative citations from the sentencia text (`extraerCitas`: leyes with/without
    artículo, decretos N/año incl. short IMPO years like 324/007, decretos-leyes, códigos,
    Constitución — conservative regex, deduplicated) into `sentencias_citas`, the
    jurisprudencia↔legislación bridge. Incremental via keyset pagination; `--full`
    reprocesses after parser changes; citas are regenerated transactionally
    (delete+insert per sentencia). `--embeddings-sentencias` then chunks the texto
    (`chunking.ts`) and embeds chunks + a sentencia-level resumen embedding.

9c. **Textos originales from IMPO** (`textos-originales.ts`, `--textos-originales`):
    articles that were repealed/superseded show up in the "actualizado" HTML (the one
    `textos.ts` scrapes) as a `<pre>` containing only `(*)` — the real text lives in a
    separate "original" document, referenced by a `TEXTO ORIGINAL:` note with a link
    (`a.linkFicha`, e.g. `/bases/leyes-originales/8569-1929/1`). That link is **always**
    used as-is from the raw HTML — never reconstructed from the number — because there
    are 7 distinct "originales" bases (`leyes-originales`, `decretos-originales`,
    `decretos-leyes-originales`, `sentencias-tca-originales`, `leyes-especiales-originales`,
    `otras-normas-originales`, `resoluciones-originales`). Pending documents are found
    with a regexp over the already-stored `raw_impo_textos_leyes.html`, scoped to laws
    with at least one `(*)` article in `leyes_articulos`, deduplicated at the document
    level (path without the trailing `/N` article segment — many articles of the same
    law point at the same document). Same pattern as `textos.ts`: `CONCURRENCIA = 3`,
    per-row `estado` (`completado|error`, self-healing retries), stored raw in
    `raw_impo_textos_originales` (key: `path`). This stage only **inserts** into that
    new table — zero impact on client-facing search until normalization consumes it.

10. **Normalization to `leyes` / `leyes_articulos`** (`normalizar.ts`): parses the raw IMPO
    HTML with cheerio into search-ready tables. `leyes` holds one row per law (`numero_ley`,
    `titulo`, `fecha_promulgacion`/`fecha_publicacion`, `firmantes`, `texto_completo`,
    `acceso`) with a GENERATED `tsvector` column (`spanish` config, titulo weighted A) and
    GIN index. `leyes_articulos` holds one row per article (`numero` like "1"/"Unico",
    `ordinal`, `texto`, `notas` from `pre.italica`) with its own tsvector — articles are
    kept in a **separate table** because they're the right search-result granularity for
    the lawyer-facing search engine (big laws would drown relevance as single documents).
    `acceso` ∈ `completo|sin_acceso|sin_texto`: IMPO returns an "Acceso no válido" page
    for laws not yet publicly released — those are detected, marked `sin_acceso`, and
    their `raw_impo_textos_leyes` row is flipped back to `error` so `--textos` re-fetches
    them later (self-healing). Incremental by default (only laws whose raw rows are newer
    than `fecha_normalizacion`); `--full` reprocesses all. Chained after `--textos` inside
    every non-dry-run `--diario`, so the cron keeps the search tables current. FTS queries
    can use `websearch_to_tsquery('spanish', ...)` + `ts_rank` + `ts_headline` over
    `leyes_articulos.tsv` (verified working). Semantic/embedding search can be layered
    on later (e.g. pgvector over articles) without schema changes to raw tables.
    **`(*)` articles** (repealed/superseded, see 9c): if the parser found a `linkOriginal`
    and its document is already `completado` in `raw_impo_textos_originales`, the `(*)`
    is replaced by the real text (`extraerArticuloOriginal`) and `leyes_articulos.
    origen_texto` is set to `'original'` (default `'actualizado'`); `texto_completo` is
    rebuilt from the filled-in articles. If the document isn't downloaded yet, the `(*)`
    is left as-is — self-healing, the next `--textos-originales` + `--normalizar` run
    fills it in. `--solo-vacios` scopes `--normalizar` to laws with at least one `(*)`
    article still pending, so a production backfill doesn't have to re-normalize (and
    lose the embeddings of) the full ~42k-law corpus for a ~6k-law fix. See
    `docs/runbook-textos-originales.md` for the production rollout procedure.
    **Anexo-reglamento** (see `BUG-anexos-no-scrapeados.md` §6 quater, at the repo root
    one level up): laws whose approving article has real text (not `(*)`) but the actual
    articulado lives in a separate reglamento document neither `--solo-vacios` (no `(*)`
    to match) nor the incremental filter (already normalized before the anexo was
    downloaded) reach. `--solo-anexos` mirrors `--solo-vacios` for this case: it scopes
    `--normalizar` to laws whose HTML has the decretos-reglamento anexo anchor AND whose
    document is already `completado` in `raw_impo_textos_originales`, replacing the
    manual `UPDATE leyes SET fecha_normalizacion='1970-01-01'` workaround used in the
    local run. Its SQL must mirror the path-normalization regex used by
    `buscarPendientes()` (`src/ingesta/textos-originales.ts`) and `normalizarPathAnexo()`
    (`src/ingesta/normalizar-core.ts`) — a divergence between the three silently leaves a law
    unfilled.

11. **Plain-language summaries + topic tags with Gemini** (`resumenes.ts`, `--resumenes`):
    the raw law text has no human-readable summary for result cards, so we precompute one
    per law with the Gemini API (`gemini-2.5-flash`, free tier) — in the INGESTION, never
    at query-time (search principle 2). Each call returns `{ resumen, temas }`: `resumen`
    is a **descriptive, neutral** plain-language summary (what the norm regulates, no legal
    interpretation/advice — principle 4), `temas` are 1-3 ramas del derecho from a
    **controlled list** (`RAMAS` in `resumenes.ts`: laboral, penal, civil, tributario,
    familia…), filtered server-side against that set so the LLM can't invent free-form
    keywords (which drift and add noise). Stored in `leyes.resumen` / `leyes.temas`
    (`TEXT[]`) / `leyes.temas_texto` (flat copy of temas — `array_to_string` isn't
    IMMUTABLE so the array can't go straight into the generated tsv). Both `resumen` and
    `temas_texto` feed `leyes.tsv` at **weight B** (high value for colloquial queries and
    for disambiguating "is about" vs "merely mentions"); `temas` also powers faceted
    filtering by rama. Structured JSON output via Gemini's `responseSchema`. Incremental
    (`resumen IS NULL`, ordered `numero_ley DESC` so reruns resume where they left off),
    self-healing (failed laws retried next run). **Free-tier rate limits** (gemini-2.5-flash:
    10 RPM, 250 RPD): `PAUSA_MS = 6500` (~9/min, under 10 RPM) and `CUOTA_DIARIA = 240` cap
    per run (margin under 250/day); a 429 after all retries = daily quota exhausted → the run
    stops cleanly (`break`) and continues next day (quota resets midnight Pacific). Full
    corpus (~4.7k laws) takes ~3 weeks of daily runs. Needs `GEMINI_API_KEY` in `.env`;
    if missing, the job warns and no-ops (never fatal). **Embedding chain:** right after
    summarizing, `--resumenes` calls `generarEmbeddingsLeyes` (`embeddings.ts`) to vectorize
    the new summaries into `leyes.embedding` (`vector(384)`, HNSW; embeds "Ley N: título\n
    resumen" with the same e5 model as articles) — so each summary becomes a law-level
    semantic vector. **Daily cron** (`30 5 * * *` America/Montevideo, after the
    Pacific-midnight quota reset, before the 7am `--diario`): runs `--resumenes`, and on a
    full run (no `--limite`) emails ONE report via `mailer.ts` AFTER both summarizing and
    embedding — laws summarized this run, summaries vectorized, total done vs remaining,
    percentage, ETA. Debug runs with `--limite=N` skip the email (`limite === undefined`
    gate in index.ts). **New laws**: the `--diario` chain (after textos→normalizar→article
    embeddings) also calls `resumenes` + `generarEmbeddingsLeyes`, so newly promulgated laws
    get summarized + embedded on discovery (no email there — the nightly cron owns the
    report; the daily cap + 429 stop keep daytime runs from blowing the quota). Surfaced by
    the API on `/api/leyes`, `/api/leyes/:fuenteId`, `/api/buscar/leyes`. (Law-level
    `leyes.embedding` is populated but not yet wired into `/api/buscar/leyes` — that
    endpoint is still pure FTS; hybridizing it like `/api/buscar/articulos` is the natural
    next step.)

12. **Query-reformulation suggestions** (`ingesta/sugerencias-core.ts` +
    `ingesta/sugerencias.ts` + `ingesta/sugerencias-llm.ts` + `comun/sugerencias-db.ts`,
    `--sugerencias` / `--sugerencias-llm`):
    when a search is badly phrased, the API returns a `sugerencia` field ("probá con: …")
    that the frontend offers as a link. Mined OFFLINE from the search log, never generated
    at query-time (principle 2) — query-time is a lookup in an in-memory map, zero DB hits.
    - **Real pairs first** (`--sugerencias`, no AI): `sesionizar()` groups `busquedas_log`
      rows into sessions per `ip_hash` (30-min inactivity gap), **collapsing the tab
      fan-out** (the frontend hits /leyes + /articulos + /sentencias with the same `q`, so
      one search is three rows — but only CONSECUTIVE repeats collapse: A→B→A stays three
      steps, since going back to A is the signal that B failed). `extraerPares()` then keeps
      sessions where the FIRST query has no anchor and a LATER one does — anchor = a click
      or a `dwell_ms >= 15s` in `eventos_navegacion`. That pair is a rewrite a real human
      wrote. `agruparPares()` counts DISTINCT people and, when the same bad query led to
      different destinations, keeps the most-voted one (and drops the case entirely on an
      exact tie — no criterion to pick).
    - **LLM second** (`--sugerencias-llm`), only for failed queries nobody rewrote:
      qwen2.5:7b via local Ollama (`SUGERENCIAS_OLLAMA_MODEL`), few-shot prompted with the
      real pairs above (a generic model doesn't know "echar a un empleado" leads to
      "notoria mala conducta"). Two filters before anything is proposed: `validarCandidata()`
      (pure) rejects **any suggestion containing a digit** — an hallucinated ley number
      offered as a suggestion is exactly the legal risk principle 3 forbids, and a number
      that exists but is wrong is worse and harder to catch — plus empties, >120 chars and
      rewrites that normalize to the query itself; then `contarResultados()` runs the real
      search and drops anything matching nothing.
    - **Everything is born `pendiente`.** Only `estado = 'aprobada'` rows reach query-time
      (`comun/sugerencias-db.ts` filters on it). Moderation via `/api/admin/sugerencias`
      (panel) (the CLI is read-only: `--sugerencias --revisar`); the criterion and the daily
      routine live in the `revisar-sugerencias` skill (`.claude/skills/`). Moderation lives
      in the admin endpoints and NOT in the CLI because approving has to reload the server's
      in-memory map, which a separate process can't do. Rejecting sets
      `estado = 'rechazada'` and KEEPS the row — a tombstone so the next mining run doesn't
      re-propose the same thing; there is deliberately no endpoint that deletes rows.
      `PUT /api/admin/sugerencias/:q` writes one by hand (`origen='manual'`, exposed as the
      panel's new-suggestion form) — the main path today, since mining proposes almost
      nothing at current traffic.
    - **MEASURED YIELD (2026-08-15, prod replica, 25 days / 2.534 searches / 657 people):**
      740 sessions → 13 pairs → **0 with >= 2 people**. With the default
      `--min-personas=2` this job proposes NOTHING at current traffic, so the realistic
      workflow today is `--min-personas=1 --dry-run` plus hand-curation in the panel, not
      automated proposal. Of those 13, twelve are genuine reformulations and one is the
      widening case the overlap guard can't see ("despido indirecto" → "despido").
      Without the overlap guard it was 47 pairs with ~6-8 useful ones: the session
      heuristic alone can't tell "rephrased the same need" from "went on to search
      something else", and most raw pairs were topic jumps ("Nocturnidad" → "Licencia
      anual").
    - **Never on identifiers**: `interpretarQuery` (`api/buscar/interpretar.ts`) skips the
      lookup entirely when a ley, artículo or decreto number was extracted (principle 3) —
      it's not enough that `normalizarParaFeedback` returns `""` for the pure case, since
      "artículo 26 constitución despido" has both an identifier and conceptual text. Keyed by
      `q_normalizada`, so suggestions are word-order insensitive like the rest of the
      feedback/log pipeline. The admin `PUT` normalizes the key it receives: storing a raw
      phrase would leave a row that silently never fires.

13. **Curated highlighted norm** (`comun/destacados-db.ts`, table `destacados`, admin CRUD
    at `/api/admin/destacados`): the norm a moderator picked BY HAND as the answer to a
    query. `/api/buscar/leyes` returns it in a `destacado` field, with the same shape as a
    `data` hit (plus `nota`/`via`), and the frontend paints it above the list, labeled "Norma
    más relevante" (never "the answer" — principle 4: sources, not legal conclusions).
    - **Why a third lever**: `alias_leyes` resolves an exact nickname, `feedback_relevancia`
      PUSHES a score. Neither fixes the case where the central norm doesn't repeat the term
      in its `titulo` (weight A) and hundreds of sectoral norms do: it stays buried no matter
      how the user rephrases. Real case: "recibo de sueldo" → decreto 278/2017 (Planilla de
      Trabajo Unificada, art. 19 obliges the employer to hand over the pay slip), absent from
      every page of results, drowned by Consejos de Salarios decretos.
    - **The trigger is SEMANTIC, and that's the whole point.** `sugerencias_query` fires only
      on the exact normalized key, which makes it nearly useless in practice ("recibo de
      sueldo" and "no me entregan recibos" are different keys). Here the cascade is exact →
      cosine over `q_embedding` >= `UMBRAL_SIM_DESTACADO` (0.92, env
      `BUSCAR_UMBRAL_SIM_DESTACADO`), the same pattern as the feedback boost.
    - **GOTCHA — both sides must embed the SAME representation.** `q_embedding` is computed
      over `q_normalizada`, so query-time embeds `normalizarParaFeedback(q)` too, NOT
      `interp.textoConceptual` (which is what the search branch embeds). With the crossed
      comparison the similarity degrades and the semantic branch stops firing where it
      should — and the integration tests can't see it, because the embeddings mock returns a
      fixed vector for every text. Measured against the prod replica, anchor "recibo de
      sueldo" (cosine between normalized keys): useful paraphrases land at 0.9208-0.9547 and
      unrelated controls at 0.8350-0.8678. The noise floor is high (two unrelated queries
      already sit at 0.83), so lowering the threshold is not free — cover extra phrasings by
      curating the key in the panel, not by loosening it for everyone.
    - Both levers share one memoized vector. `buscarFactoresAprobados`
      (`api/server-comun.ts`) had the same crossed-comparison bug and it IS fixed: the two
      handlers build `obtenerVecClave()` over `normalizarParaFeedback(q)` and hand it to the
      feedback boost and to the highlighted norm alike, so a search now pays two distinct
      embeddings (that's why `precalentar()` warms the normalized key too). Careful with
      where that `let` goes: it has to be declared BEFORE the first
      `buscarFactoresAprobados` call, or the TDZ `ReferenceError` lands inside that
      function's try/catch and silently degrades to "no boost".
    - Never on identifier queries (`tieneIdentificador`, principle 3): without that guard
      "ley 19889 recibo de sueldo" normalizes to the same key as "recibo de sueldo" and
      someone asking for a norm BY NUMBER would get a different one highlighted.
    - The highlighted norm is removed from `data` (so the frontend doesn't paint it twice)
      but `total`/`conteos` are NOT adjusted — they keep counting what's in the corpus, which
      is what the tab badge promises. It's also filtered by the open tab (`?tipo=`), and with
      the table empty the whole feature costs zero (`hayDestacados()` cached 60s, invalidated
      by every admin mutation).

### Data quirks (from the real JSON response)

- All fields come back as **strings**, even numeric-looking ones (`Numero_de_Ley`, `Asunto`,
  `Leyes_Referenciadas`, etc.).
- `Asunto` is HTML-wrapped (`<a href="...ficha-asunto/166897/...">166897</a>`) — stored raw,
  unparsed; parsing happens at normalization time, not in the scraper.
- `Fecha` appears as ISO (`2026-03-19`) or `DD-MM-YYYY HH:MM`.
- `Texto_Actualizado` (IMPO link) is empty for laws before ~1985 — expected, not an error.
  Rows with an empty link are excluded from the `textos.ts` pending query.
- At least one row has `Numero_de_Ley = "0"` (a 1997 pensión graciable) — its IMPO URL
  returns a 200 with a stub page; stored as-is, to be dealt with at normalization time.
- `Leyes_Referenciadas` / `Leyes_que_referencia` are **counts**, not lists of citations.
- The JSON response can be a bare array or `{ data: [...] }` — `descargarRango()` handles both.
- Rows without a parseable `Numero_de_Ley` are skipped (counted as "saltadas"), never fatal.

### Networking conventions

- Always fetch via `fetchConTimeout()` (30s `AbortController` timeout).
- Descriptive `User-Agent` (`USER_AGENT` in `utils.ts`).
- Retries: `MAX_REINTENTOS=3` with exponential backoff (`BACKOFF_BASE_MS=1000`), in `scraper.ts`.
- `PAUSA_ENTRE_REQUESTS_MS=500` pause between yearly requests in backfill.

### API server (`src/server.ts`)

Independent Express service exposing read-only, paginated access to the raw table — designed
so the frontend (`uruleyes-frontend`, a separate repo) can consume the data over HTTP instead
of connecting to PostgreSQL directly. It shares only the DB connection (`db.ts`) with the
scraper, no other state or process.

- `npm run serve` (or `npx tsx src/server.ts`) — listens on `PORT` (default `4000`).
- `CORS_ORIGIN` env var: comma-separated list of allowed origins; if unset, allows all origins.
- `GET /health` → `{ "ok": true }`
- `GET /api/raw/parlamento-leyes-promulgadas?page=1&pageSize=20` (`pageSize` capped at 100,
  default 20) → rows ordered by `año_consultado DESC, id DESC`, payload returned unmodified:
  ```json
  {
    "data": [{ "id": 1, "fuente_id": "parlamento-ley-20403", "año_consultado": 2025, "fecha_scraping": "...", "payload": { "...": "..." } }],
    "page": 1,
    "pageSize": 20,
    "total": 4755,
    "totalPages": 238
  }
  ```

- `GET /api/raw/impo-textos-leyes?page=1&pageSize=20` — same pagination envelope, but
  **without** the `html` field (it can be tens of KB per row); returns metadata plus
  `html_length`. Rows ordered by `id DESC`.
- `GET /api/raw/impo-textos-leyes/:fuenteId` (e.g. `parlamento-ley-20460`) — single row
  **with** the full raw `html`; `404` if that law's text hasn't been scraped yet.

- `GET /api/leyes?page=&pageSize=` — paginated list of the normalized `leyes` table
  **without** `texto_completo` (returns `texto_length`); ordered by `numero_ley DESC`.
- `GET /api/leyes/:fuenteId` — one law with `texto_completo` plus its `articulos`
  (`ordinal`, `numero`, `texto`, `notas`); `404` if not normalized.
- `GET /api/buscar/leyes?q=...&page=&pageSize=` — natural-language search over `leyes.tsv`.
  `q` first goes through the deterministic pre-parser (`interpretarQuery()` in
  `src/busqueda.ts`): "ley 19.889" or purely numeric `q` → exact `numero_ley` filter
  (never fuzzy); relative dates ("después de 2020", "antes de 1995", "entre X y Y",
  "desde/hasta/en/del YYYY") → `fecha_promulgacion` range; domain stopwords
  ("ley(es)", "norma(s)") dropped. The remaining conceptual text is tokenized and
  synonym-expanded (`SINONIMOS` map, colloquial→legal, e.g. inquilino→arrendatario) into
  a `to_tsquery` — unless `q` has explicit syntax (quotes/OR/`-term`), which is honored
  verbatim via `websearch_to_tsquery` without synonyms. Implicit-AND with OR fallback
  when 0 results. Hits include `rank` + `ts_headline` `fragmento` + `articulo` (the number of
  the article the fragment came from; `null` in `modo: "filtros"`, when the fragment
  degrades to the law's prefix, and also when the norm's full title matches the user's `q`
  exactly — see `tituloPromovible()` in `src/api/buscar/titulo-matching.ts` — in which case the fragment
  is deliberately shown from the law's own prefix rather than from whatever article happens to
  match by text; within that prefix `ts_headline` highlights wherever the query terms actually
  land, not necessarily the very start, e.g. searching "codigo civil" against the real Código
  Civil highlights arts. 21/23/24, not article 1 — the point is that it never shows article
  187 on alimony just because that article's text happens to contain both words); the response carries
  `modo` (`"and"`|`"or"`|`"filtros"` — the latter when only filters remain, ordered by
  `numero_ley DESC`), `filtros` (numero_ley/fecha_desde/fecha_hasta) and `sinonimos`
  applied, so the frontend can render active filters and "buscando también: …".
- `GET /api/buscar/articulos?q=...` — same query pipeline, but **hybrid**: a window of up to
  `CANDIDATOS_FTS` FTS candidates (default 200, env `BUSCAR_CANDIDATOS_FTS`; the FTS branch is the
  navigable backbone, with the AND→OR cascade) are fused via Reciprocal Rank Fusion (k=60) with
  the top-50 semantic candidates (cosine over `leyes_articulos.embedding`, pgvector HNSW;
  the query is embedded locally with multilingual-e5-small, ~10ms). The RRF fusion lives in
  `src/ranking.ts` (`fusionarRRF`, pure + unit-tested). Anti-noise tuning:
  semantic candidates need cosine similarity >= 0.85 (`UMBRAL_SIM_SEMANTICA`) and the
  semantic branch weighs 0.5 vs FTS's 1 in the RRF (`PESO_RAMA_SEMANTICA`) — semantics
  complements keyword matches rather than competing head-to-head (e5-small compresses
  similarities, so the threshold alone can't separate fine; see
  docs/decisiones-busqueda.md). Pre-parser filters
  (date range, ley number) apply to both branches. Each hit carries `origen`
  (`fts`|`semantica`|`ambos`) and the response a `semantica` boolean. If pgvector isn't
  installed or no embeddings exist yet, it degrades cleanly to pure FTS
  (`semantica: false`). **Pagination is real**: the fused list is sliced by `page`/`pageSize`,
  so every page is reachable; `total` is the navigable count and `totalCoincidencias` is the
  honest match count (exact FTS `count(*)` + semantic-only extras), which exceeds `total` only
  when the FTS window was truncated (then the UI shows "N coincidencias · mostrando las M más
  relevantes"). This is the primary search endpoint for the lawyer-facing UI.
- Semantic prerequisites: the `vector` extension must exist in Postgres (pgvector is not
  in the Arch repos — build from source and `sudo make install`); migrations then add
  the `embedding vector(384)` column + HNSW index automatically (and just warn if the
  extension is missing), and `--embeddings` backfills vectors.
- Search endpoints return `400` if `q` is missing/empty; response envelope adds `q` to the
  standard pagination fields.
- **Search log + MODERATED relevance feedback + ranking boost**: every `/api/buscar/*`
  request logs a row to `busquedas_log` (`ip_hash`, `q`, `q_normalizada`, `endpoint`, `modo`,
  `total`) via a fire-and-forget `INSERT` **after** `res.json()` (never awaited, errors only
  `console.warn`) — so a slow/failed log write can never affect the response. `ip_hash` is
  `sha256(ip + FEEDBACK_SALT)`; the raw IP (`req.ip`, or `CF-Connecting-IP` behind the
  Cloudflare Tunnel — `trust proxy` is set to `1`) is never stored. `q_normalizada` comes
  from `normalizarParaFeedback()` in `src/busqueda.ts`: the same conceptual tokens the
  pre-parser feeds to `to_tsquery`, unaccented, deduped, sorted alphabetically and
  space-joined — order-insensitive ("despido indirecto" == "indirecto despido"), empty
  for identifier-only queries ("ley 19.889", pure filters).
  `POST /api/feedback { q, fuenteId, articuloId? }` lets a client PROPOSE that a norm
  (`fuenteId`; `articuloId` optional, future per-article granularity) is the right answer
  for a query — the vote only creates/grows a **pending** proposal in `feedback_relevancia`,
  it never boosts ranking by itself (see moderation rationale in
  `docs/decisiones-busqueda.md`): validates `q` (non-empty, <=500 chars), `fuenteId`
  (non-empty, must exist in `leyes` — `404` otherwise), and `articuloId` if present (positive
  integer that exists in `leyes_articulos` **and** belongs to that `fuenteId` — `400`
  otherwise, not `404`); rejects identifier-only `q` (`normalizarParaFeedback` returns `""`
  — a `400`, feedback doesn't apply to exact-number lookups), rate-limits to one vote per
  `ip_hash` every 90s (`src/rate-limit.ts`, `crearLimitadorCooldown` — pure, clock-injectable,
  same pattern as `middleware.ts`'s `crearRateLimitPorIp` but a single-event cooldown instead
  of a fixed-window counter) → `429` + `Retry-After`. A duplicate `(ip_hash, q_normalizada,
  fuente_id)` in `feedback_votos` (`ON CONFLICT DO NOTHING`) returns
  `200 { ok: true, yaVotado: true, votos }` without incrementing; a new vote upserts
  `feedback_relevancia` (key `(q_normalizada, fuente_id, COALESCE(articulo_id, 0))`,
  `votos = votos + 1`, `estado` untouched — a rejected proposal that gets more votes stays
  rejected; an approved one stays approved and its boost factor keeps growing), embeds
  `q_normalizada` server-side (never trusts a client-supplied embedding) into `q_embedding`
  when pgvector is available, and returns `201 { ok: true, votos }` (never exposes `estado`).
  `buscarFactoresAprobados()` (`src/server.ts`) computes a `Map<fuenteId, factor>` from
  **APPROVED** proposals only (`estado = 'aprobada'`, set by an admin — see below) whose
  `q_normalizada` matches — exact match first, else (if semantic search is operative) cosine
  similarity of `q_embedding` >= `UMBRAL_SIM_FEEDBACK` (0.92, stricter than
  `UMBRAL_SIM_SEMANTICA` since there's no exact-match fallback once you're in the semantic
  branch); `factor = 1 + min(0.5, log(1 + votos) * 0.35)` (scale tuned for low traffic —
  one approved vote already moves ×1.24, ceiling reached at ~3 votes), a logarithmic ceiling so a
  heavily-voted norm can't dominate the ranking outright. Shared by both search endpoints,
  each mapping `fuenteId` to its own result unit: `/api/buscar/articulos` maps it to a
  `Map<articuloId, factor>` scoped ONLY to the already-candidate ids (FTS ∪ semantic pools,
  via `SELECT id, fuente_id FROM leyes_articulos WHERE id = ANY(...)` — never the whole norm)
  before passing it as `promovidos` to `fusionarRRF()` (`src/ranking.ts`, a boost mirror of
  `penalizados`/`factorPenalizacion`); `/api/buscar/leyes` computes the map once (with the
  ORIGINAL user `q`, not the re-interpreted one from the "sin comillas" cascade — that's the
  query that was actually voted on) and joins it into the ranking query via a parameterized
  `unnest($fuentes::text[], $factores::float[])` (never string interpolation), multiplying
  `ts_rank(...) * derogation-penalty * COALESCE(factor, 1) AS rank` — only when there's a
  text expression (never in `modo: 'filtros'`). If the feedback lookup fails for any reason,
  it's caught and warned — the search still returns, just without the boost.
- **Admin endpoints** (`src/admin.ts`, mounted at `/api/admin`): read-only panel-interno
  access to `busquedas_log` plus feedback moderation, never public. Auth: header
  `X-Admin-Key` compared against `process.env.ADMIN_KEY` with `crypto.timingSafeEqual`
  (constant-time; buffers of different length short-circuit to `401` without calling it,
  since `timingSafeEqual` throws on length mismatch); with no `ADMIN_KEY` set in the
  environment, all endpoints are **always** `401` (`{ error: "No autorizado" }`, no further
  detail) — off by default. Rate-limited with `crearRateLimitPorIp` (60 req/min), never
  cached (internal data, always fresh) and never logged to `busquedas_log` itself (not a
  user search).
  - `GET /api/admin/busquedas?texto=&desde=&hasta=&endpoint=&modo=&sinResultados=&ipHash=&page=&pageSize=`
    — paginated raw rows, `ts DESC, id DESC`. `texto` does `ILIKE '%…%'` over `q` OR
    `q_normalizada` (`%`/`_` escaped); `desde`/`hasta` filter `ts` (ISO or `YYYY-MM-DD`,
    `400` if unparseable); `endpoint` must be `leyes`|`articulos` (`400` otherwise);
    `sinResultados=1` filters `total = 0`; pagination defaults to 50/page, capped at 200
    (its own `parsePaginacionAdmin`, separate from the public `parsePaginacion`'s 20/100).
  - `GET /api/admin/busquedas/agregados?desde=&hasta=` — summary metrics over the same
    date filters: `total`, `usuariosUnicos` (`count(DISTINCT ip_hash)`), `sinResultados`,
    `pctSinResultados` (1-decimal round, `0` if `total` is `0`), `topQueries` (top 10 by
    count grouped by `q_normalizada`, excluding `q_normalizada = ''`, each
    `{ qNormalizada, veces, usuarios }`) and `topSinResultados` (same shape, scoped to
    `total = 0` rows).
  - `GET /api/admin/feedback?estado=pendiente|aprobada|rechazada&page=&pageSize=` — paginated
    feedback proposals, `votos DESC, ultima_vez DESC`; without `estado` lists all
    (`400` on an invalid `estado`). Each row carries `id`, `q`, `q_normalizada`, `fuente_id`,
    `articulo_id`, `votos`, `estado`, `primera_vez`, `ultima_vez`, plus the norm's `titulo`/
    `numero_ley`/`tipo_norma`/`anio_norma` (JOIN `leyes`) and `busquedas` (count of
    `busquedas_log` rows with that `q_normalizada` — a signal for the moderator to decide).
  - `POST /api/admin/feedback/:id/aprobar` / `POST /api/admin/feedback/:id/rechazar` —
    flip a proposal's `estado`; idempotent and reversible (can approve an already-rejected
    proposal and vice versa), `{ ok: true, estado }`, `404` if the id doesn't exist.
- **Client secret** (`crearVerificadorSecretCliente` in `src/middleware.ts`, mounted right
  after `app.set("trust proxy", 1)`, before the rate limiters and search cache): header
  `X-Client-Secret` checked against `process.env.CLIENT_SECRET` (same constant-time
  `crypto.timingSafeEqual` pattern as admin auth). This is a **deterrent**, not real auth —
  the value ships in the frontend SPA bundle and is trivially extractable via devtools; it
  just raises the bar against casual/scripted direct hits on the public API. **Off by
  default**: with no `CLIENT_SECRET` set, the middleware no-ops and the API stays as open as
  today — so backend/frontend deploy order never matters. Exceptions (pass without the
  header): `/health` and `/api/admin/*` (the internal panel uses its own `X-Admin-Key`).
  Must match `VITE_API_CLIENT_SECRET` on the frontend's Vercel project.

### Search architecture decisions

See `docs/decisiones-busqueda.md` for the agreed search-architecture principles (single
Postgres, no LLM at query-time, exact match for law/article numbers — never fuzzy, sources
not legal conclusions / no answer-writing RAG) and the roadmap (unaccent + synonym
dictionaries → deterministic query pre-parser for dates/type/number → pg_trgm typo
tolerance → pgvector + RRF only when real coverage complaints appear). Consult it before
adding search features.

### Evaluación / harnesses A/B

- **Ranking golden set** (`src/eval/golden.ts` + `src/eval/evaluar.ts`): set semilla de queries
  con la ley esperada, corrido por `scripts/eval-ranking.ts` (`ADMIN_KEY=... npx tsx
  scripts/eval-ranking.ts`) contra el canal interno `/api/admin/buscar/leyes`; imprime en qué
  puesto salió cada esperado y la precisión top-K. Núcleo puro (`evaluarGolden`, sin HTTP/DB),
  reusado por los tests con una `buscar` falsa.
- **Fragmento A/B** (`src/eval/consultas-fragmento.ts` + `src/eval/fragmento.ts`): mide qué % de
  resultados del top-K trae el término resaltado (`<b>`) en su `fragmento`, comparando la rama
  actual contra `origin/main` — `npm run eval:fragmento` (`scripts/ab-fragmento.sh`) levanta los
  dos servers contra `uruleyes_codigos` y corre `scripts/eval-fragmento.ts`. Criterio de
  aceptación: ninguna consulta empeoró (exit code 1 si no); ver
  `docs/runbook-ab-fragmento.md`. No mide latencia — se mide ad-hoc con `psql` y
  `EXPLAIN (ANALYZE, TIMING OFF)` cuando hace falta, ver el runbook.

## Deployment

This machine runs the backend as a Docker container (`Dockerfile`, `docker-compose.yml`,
`deploy.sh`), exposed publicly via a Cloudflare Tunnel — see `docs/ANALISIS-SERVIDOR.md` for
the full server setup, hardening checklist, and phased history. The frontend deploys
separately on Vercel from the `uruleyes-frontend` repo.

Only the API (`src/server.ts`) is containerized — the scraper/pipeline commands (backfill,
diario, normalizar, resumenes, embeddings) keep running on the host, cron-scheduled, outside
Docker. Postgres also stays on the host (pgvector was built from source there) — the container
reaches it via `host.docker.internal` (mapped to the host gateway via `extra_hosts`, since that
hostname isn't automatic on Linux like it is on Docker Desktop).

Three environments were designed (testing/prep/prod, each with its own database), but as of
2026-07-05 the dedicated server machine runs **prod only**, pointed directly at the `uruleyes`
database (the one with the real scraped/normalized data — `uruleyes_prep`/`uruleyes_prod` were
empty placeholder DBs and got dropped once this was noticed). `prep` is not running anywhere
right now; if an on-demand validation environment is needed again, decide then where it runs
(this machine or elsewhere) and give it its own database at that point — don't silently reuse
`uruleyes`.
- **testing**: local dev flow (`npm run serve` by hand against a Postgres db) — happens on a
  personal dev machine, not this server.
- **prep**: dockerized, on-demand (`docker compose --env-file .env.prep up -d --build`,
  `... down` when done) — currently unused/not running.
- **prod**: the only one meant to run 24/7 (`restart: unless-stopped` in `.env.prod`).
  `DATABASE_URL` points at `uruleyes` (the real data — not `uruleyes_prod`, which no longer
  exists). Hard `mem_limit`/`cpus` caps in `docker-compose.yml` so it can never starve the host
  machine.

Both `.env.prep`/`.env.prod` set `DATABASE_URL` to their own database and `EMBED_WORKERS` (the
worker-thread pool for query-time semantic embedding inference, see `src/embeddings.ts`) lower
in prod (1) than prep (2) to trade a bit of semantic-search latency for a smaller CPU footprint.
`EMBED_BATCH` (`src/embeddings-core.ts`, default 16) caps how many texts go into a single call
to the ONNX model inside `embeber()`: onnxruntime's memory arena allocates fresh for every new
`(batch_size, seq_len)` combination it sees and never releases it, so an uncapped batch (e.g. a
sentencia chunked into 262 pieces embedded in one call) drives RSS up — measured at 4.1 GB for a
batch of 262, and it doesn't come back down — until it hits the systemd cgroup's memory limit and
gets throttled. Gotcha: `EMBED_BATCH=0` (or a non-integer or negative value) does NOT mean
"uncapped" — it falls back to the default of 16 (defensive parsing).
`GEMINI_API_KEY`/SMTP vars are intentionally not passed to the container — `server.ts` never
reads them (only the host-side `resumenes.ts`/`mailer.ts` jobs do).

`CORS_ORIGIN` in `.env.prod` is a placeholder domain (`https://uruleyes.uy`) — update it once
there's a real domain/reverse proxy in front (see `deploy/Caddyfile` / `deploy/nginx.conf`).

**Host-side prerequisites** (one-time setup on this dev machine, not part of the repo):
Postgres's `listen_addresses` includes the fixed Docker subnets below plus `172.17.0.1`
(`docker0`'s gateway — `host.docker.internal` via `extra_hosts: host-gateway` always resolves
there on Linux regardless of which bridge network the container is actually on, a Docker Engine
quirk that doesn't apply to Docker Desktop's Mac/Windows VM); `pg_hba.conf` has a `trust` line
per environment subnet (matches by source IP, not destination); `ufw` allows port 5432 from each
of those subnets. Each environment's network has a **fixed subnet** pinned in `docker-compose.yml`
(`networks.api.ipam.config.subnet`, set via `DOCKER_SUBNET` in `.env.prep`/`.env.prod` —
`172.20.0.0/24`/`172.21.0.0/24`) instead of letting Docker assign one dynamically: pg_hba/ufw
authorize by subnet, so a subnet that changes on every `--build`/`down`/`up` would silently break
host DB access. Also: `docker-compose.yml` sets a top-level `name: uruleyes-${ENV_NAME}` — without
it, `.env.prep` and `.env.prod` share the same Compose project (derived from the directory name)
and the same service name (`api`), and Compose identifies containers by project+service rather
than `container_name`, so bringing up one environment would silently delete the other's container.
`server.ts` runs `ejecutarMigraciones()` before listening (only on the real entry-point path, not
when imported by integration tests) so a brand-new empty database gets its schema on first boot —
this only happens at the API container's startup, not via any other trigger.

## API testing policy

Cuando Claude (o un subagente) necesite consultar la API de Uruleyes (búsquedas, admin, lo que
sea), SIEMPRE hacerlo por SSH contra localhost en el server:
`tailscale ssh usuario@servidor "curl -s http://127.0.0.1:4000/api/..."` — NUNCA contra el dominio
público (api por Cloudflare). Motivo: no contaminar las métricas/analytics de Cloudflare con
tráfico nuestro de testing. (Ojo: igual quedan registradas en `busquedas_log` del backend — si
se analiza el log después, las búsquedas de testing aparecen ahí.)

## Git push policy

SSH to GitHub is NOT broken on this machine — the key (`~/.ssh/id_rsa`) has a passphrase and
is intentionally not loaded into an agent. **The user runs pushes themselves** (the passphrase
prompt is interactive). Claude Code must not push: don't work around SSH with HTTPS+token
pushes, don't try to load the key. When a push is needed, hand the user the exact
`git push` command to run. Read-only fetches are fine if needed (e.g.
`git fetch https://github.com/nievasdev/<repo>.git main`).

## Conventions

- Code, comments, commit messages, and CLI flags are in **Spanish** (e.g. `--solo-año`,
  `buscarNormas`, `descargarRango`). Match the surrounding language when editing.
- Uses **npm** (`package-lock.json`).
- IMPO is treated as the authoritative legal source; every result links back to it.

## Out of scope for this scraper

- Pre-1985 laws (not in this dataset; would need a different scraper for individual pages).
- Normalization to final schema — deferred until there's empirical evidence of needed shapes.
