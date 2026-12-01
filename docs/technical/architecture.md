# Architecture

## What the backend is

A single TypeScript project (one `package.json`) with two kinds of entry points that share only
the database:

- **The ingestion CLI** (`src/ingesta/index.ts`): scrapers, normalization and enrichment, run by
  hand or by cron on the host.
- **The API** (`src/api/server.ts`): a read-only Express server, the only thing that runs in a
  container.

```
parlamento.gub.uy · impo.com.uy · bjn.poderjudicial.gub.uy
        │  scrape (raw, as received)
        ▼
   src/ingesta  ──►  PostgreSQL  ──►  src/api (Express, port 4000)
        ▲             (one DB:          │  HTTPS, JSON (Cloudflare Tunnel)
        │              FTS + pgvector)  ▼
   Gemini / Ollama,                uruleyes-frontend (Preact SPA, Vercel)
   local e5 embeddings             internal admin panel
```

The frontend (`uruleyes-frontend`) and the admin panel (`uruleyes-panel`) are separate
repositories. They share no code and no process with this one: only the HTTP API. The contract
on the frontend side is `VITE_API_URL`; on this side, `CORS_ORIGIN` must include the frontend's
origin.

## Layout

```
src/
  api/            HTTP: Express app, routers, middleware
    buscar/       the three search endpoints and their pure ranking cores
    server.ts     app assembly (middleware order, routers, error handler) and startup
    server-comun.ts  helpers shared by handlers (pagination, logging, envelope, boosts)
    admin.ts  leyes.ts  sentencias.ts  raw.ts  feedback.ts  eventos.ts  middleware.ts
  ingesta/        the CLI and every ingestion job
    index.ts      flag parsing and dispatch
    sentencias/   the case-law (BJN) scraper, parser, normalization and report
  comun/          shared by both sides
    db.ts         the pg Pool (reads DATABASE_URL)
    migrations.ts idempotent schema (CREATE ... IF NOT EXISTS), run at every start
    embeddings/   local e5 model, worker pool, case-law embeddings
    *-db.ts       in-memory maps loaded from the DB (synonyms, aliases, suggestions, featured)
  eval/           ranking and fragment evaluation cores (used by scripts/)
  __tests__/      unit (*.test.ts) and integration (*.int.test.ts) tests
scripts/          one-off scripts, evaluation runners, the ephemeral PostgreSQL helper
deploy/           systemd unit and reverse-proxy examples
loadtest/         load and stress tests
legacy/           early exploratory scripts (reference only, not built or linted)
```

## Design pattern: vertical slices with ports and adapters

Each area (searching norms, searching articles, searching case law, each ingestion source)
is a **vertical slice**: everything that changes together lives together. Inside a slice the
code is split by how it can be tested:

- **The core** — pure functions with no I/O: query interpretation, ranking fusion, promotions
  and penalties, parsers, citation extraction, chunking, validation. They receive data and
  return data, and are covered by unit tests (`*-core.ts`, `ranking.ts`, `interpretar.ts`,
  `normalizar-core.ts`, `bjn-parser.ts`, `sentencias/core.ts`, `text-chunks.ts`, `eventos.ts`
  validation, `cooldown-limiter.ts`, `roman-numerals.ts`).
- **The adapters** — the edges that talk to the outside world: Express handlers, SQL queries,
  `fetch` to the sources, the embedding model, SMTP. They are thin: they gather the data, call
  the core and write the answer. They are covered by integration tests against a real
  PostgreSQL.

Dependencies point inwards: a core never imports `db.ts`, Express or `fetch`. This is enforced
for the unit suite by `src/__tests__/pureza-unit.test.ts`, which walks the imports of every unit
test and fails if one reaches `db.ts` (unless the test mocks it). The reason is practical:
`db.ts` throws on import without `DATABASE_URL`, and CI runs the unit suite without a database.

The refactor in progress makes this explicit: cores receive their dependencies (clock, fetch,
query function) as parameters, adapters are the only place that knows about the database or the
network.

## Request flow (search)

```
request
  → client secret check          (middleware.ts)
  → per-IP rate limit             (middleware.ts)
  → response cache + coalescing   (middleware.ts)
  → in-flight cap                 (middleware.ts)
  → handler (src/api/buscar/*.ts)
      interpretarQuery()          pure: identifiers, dates, synonyms, typos, aliases
      candidate queries           SQL: full-text cascade, semantic branch (pgvector)
      ranking core                pure: RRF fusion, penalties, boosts, promotions
      detail query                SQL: fields and highlighted fragment
  → JSON response
  → search log insert             fire-and-forget, after the response
```

## Startup

`server.ts` runs the migrations, loads the in-memory dictionaries (synonyms, aliases,
suggestions) and starts listening; then it warms up the embedding model and the most frequent
queries in the background. `crearApp()` returns the configured app without listening, so the
integration tests use it through supertest without opening a port.
