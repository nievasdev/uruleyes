# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What Uruleyes is

A lawyer-facing search engine over Uruguayan legislation: it scrapes the open
"Leyes Promulgadas" dataset (parlamento.gub.uy) plus law texts and decretos (impo.com.uy),
normalizes and enriches them (plain-language summaries, topic tags, embeddings), and serves
search through a web UI.

This is a workspace of **three independent projects**, not a single app. There is **no git
repo at the root** (and none inside the subdirectories either). Each subdirectory has its own
detailed `CLAUDE.md` — read it before working in that project:

| Directory | What it is | Stack | Has its own CLAUDE.md |
|---|---|---|---|
| `Scrapper/` | Backend: scraper + normalizer + enrichment + read-only HTTP API | Node + TypeScript (tsx), PostgreSQL, Express | ✅ `Scrapper/CLAUDE.md` |
| `app/` | The real frontend SPA | Preact + Vite + TypeScript, pnpm | ✅ `Frontend/CLAUDE.md` (covers both `app/` and `Frontend/`) |
| `Frontend/` | Original zero-build static prototype that `app/` was ported from | React + Babel via CDN, no build | ✅ `Frontend/CLAUDE.md` |

## How the pieces connect

The three projects are deliberately decoupled and meant to deploy independently (separate
containers/servers). They share **no code and no process** — only an HTTP boundary and a
database:

```
parlamento.gub.uy / impo.com.uy
        │  (scrape)
        ▼
   Scrapper/  ──►  PostgreSQL  ──►  Scrapper/src/server.ts (Express API, port 4000)
        ▲                                       │  HTTP (JSON)
        │ Gemini API, local e5 embeddings       ▼
   (enrichment)                            app/ (Preact SPA, port 5173)
```

- `app/` never touches PostgreSQL directly — it consumes the Scrapper's Express API over HTTP.
  The contract is the `VITE_API_URL` env var in `app/.env` (default `http://localhost:4000`)
  pointing at the Scrapper's `PORT` (default `4000`). CORS is gated by `CORS_ORIGIN` in
  `Scrapper/.env` (defaults to allow the Vite dev origin `http://localhost:5173`).
- The data pipeline lives entirely in `Scrapper/` (raw scrape → normalize → summarize →
  embed), exposed via `/api/raw/*`, `/api/leyes*`, and `/api/buscar/*`. See `Scrapper/CLAUDE.md`
  for the full pipeline, search architecture, and endpoint reference.

## Running the whole stack locally

```bash
# 1. Backend API (from Scrapper/) — needs a populated PostgreSQL; see Scrapper/CLAUDE.md
cd Scrapper && npm install && npm run serve        # Express API on :4000

# 2. Frontend (from app/)
cd app && pnpm install && pnpm dev                  # SPA on :5173
```

The `/raw` page in `app/` requires the Scrapper API to be running. The other pages currently
run on synthetic demo data (the search UI is not yet wired to the live `/api/buscar/*`
endpoints — see the per-project CLAUDE.md files).

## Testing, lint & typecheck

One command at the workspace root verifies **both** projects (typecheck + lint + unit tests):

```bash
./test-all.sh           # or: npm test  — typecheck + lint + unit, both projects, fail-fast
./test-all.sh --quick   # unit tests only (skip typecheck/lint)
./test-all.sh --int     # + API integration tests (uses TEST_DATABASE_URL, else boots an ephemeral PG)
./test-all.sh --load    # + load tests (need the API running; see Scrapper/loadtest/)
```

Per-project: `npm run {typecheck,lint,test}` in `Scrapper/` (npm) and `pnpm {typecheck,lint,test}`
in `app/` (pnpm). Test runner is **Vitest** in both; ESLint flat config in both. Unit tests live
in `*/src/__tests__/`.

**API integration tests** (`Scrapper/src/__tests__/api.int.test.ts`, supertest): the server exposes
`crearApp()`/`iniciarServidor()` and only `listen()`s when run as the entry point, so tests import the
app without opening a port. They run against a real Postgres — `Scrapper/scripts/con-pg-efimero.sh`
boots a throwaway cluster via `initdb` (no Docker/privileges), so `npm run test:int:efimero` (or
`./test-all.sh --int`) just works. They're `*.int.test.ts` (excluded from the default unit run, own
`vitest.int.config.ts`). See `MEJORAS.md` for the full code-review findings and remaining roadmap.

## Conventions across the workspace

- Code, comments, commit messages, and CLI flags are in **Spanish** (e.g. `--solo-año`,
  `buscarNormas`, `descargarRango`). Match the surrounding language when editing.
- `Scrapper/` uses **npm** (`package-lock.json`); `app/` uses **pnpm** (`pnpm-lock.yaml`).
  Don't mix them.
- IMPO is treated as the authoritative legal source; every result links back to it.
