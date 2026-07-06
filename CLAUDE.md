# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What Uruleyes is

A lawyer-facing search engine over Uruguayan legislation: it scrapes the open
"Leyes Promulgadas" dataset (parlamento.gub.uy) plus law texts and decretos (impo.com.uy),
normalizes and enriches them (plain-language summaries, topic tags, embeddings), and serves
search through a web API.

This repo is the **backend only** (scraper + normalizer + enrichment + read-only HTTP API).
The frontend SPA (Preact + Vite) lives in a separate repo, `uruleyes-frontend`, deployed
independently on Vercel — see `Scrapper/CLAUDE.md` for the full pipeline, search architecture,
and endpoint reference the frontend consumes over HTTP.

## How the pieces connect

Backend and frontend are deliberately decoupled, in separate repos, and deploy independently:
this repo runs on a dedicated server (see `ANALISIS-SERVIDOR.md`), the frontend deploys to
Vercel. They share **no code and no process** — only an HTTP boundary:

```
parlamento.gub.uy / impo.com.uy
        │  (scrape)
        ▼
   Scrapper/  ──►  PostgreSQL  ──►  Scrapper/src/server.ts (Express API, port 4000)
        ▲                                       │  HTTPS (JSON, via Cloudflare Tunnel)
        │ Gemini API, local e5 embeddings       ▼
   (enrichment)                       uruleyes-frontend (Preact SPA, on Vercel)
```

- The frontend never touches PostgreSQL directly — it consumes this backend's Express API over
  HTTP. The contract is the `VITE_API_URL` env var on the frontend side, pointing at this API's
  public URL. CORS is gated by `CORS_ORIGIN` in `Scrapper/.env`/`.env.prod` (must include the
  frontend's deployed origin).
- The data pipeline lives entirely in `Scrapper/` (raw scrape → normalize → summarize →
  embed), exposed via `/api/raw/*`, `/api/leyes*`, and `/api/buscar/*`. See `Scrapper/CLAUDE.md`
  for the full pipeline, search architecture, and endpoint reference.

## Running locally

```bash
cd Scrapper && npm install && npm run serve        # Express API on :4000, needs a populated PostgreSQL
```

See `Scrapper/CLAUDE.md` for populating the database and running the scraper/enrichment jobs.
To run the frontend against this API locally, clone `uruleyes-frontend` separately and point
its `VITE_API_URL` at `http://localhost:4000`.

## Testing, lint & typecheck

```bash
./test-all.sh           # or: npm test  — typecheck + lint + unit
./test-all.sh --quick   # unit tests only (skip typecheck/lint)
./test-all.sh --int     # + API integration tests (uses TEST_DATABASE_URL, else boots an ephemeral PG)
./test-all.sh --load    # + load tests (need the API running; see Scrapper/loadtest/)
```

Or directly in `Scrapper/`: `npm run {typecheck,lint,test}`. Test runner is **Vitest**; ESLint
flat config. Unit tests live in `Scrapper/src/__tests__/`.

**API integration tests** (`Scrapper/src/__tests__/api.int.test.ts`, supertest): the server exposes
`crearApp()`/`iniciarServidor()` and only `listen()`s when run as the entry point, so tests import the
app without opening a port. They run against a real Postgres — `Scrapper/scripts/con-pg-efimero.sh`
boots a throwaway cluster via `initdb` (no Docker/privileges), so `npm run test:int:efimero` (or
`./test-all.sh --int`) just works. They're `*.int.test.ts` (excluded from the default unit run, own
`vitest.int.config.ts`). See `MEJORAS.md` for the full code-review findings and remaining roadmap.

## Deployment

This machine runs the backend as a Docker container (`Scrapper/docker-compose.yml`,
`Scrapper/deploy.sh`), exposed publicly via a Cloudflare Tunnel — see `ANALISIS-SERVIDOR.md` for
the full server setup, hardening checklist, and phased history. The frontend deploys separately
on Vercel from the `uruleyes-frontend` repo.

## Conventions

- Code, comments, commit messages, and CLI flags are in **Spanish** (e.g. `--solo-año`,
  `buscarNormas`, `descargarRango`). Match the surrounding language when editing.
- Uses **npm** (`package-lock.json`).
- IMPO is treated as the authoritative legal source; every result links back to it.
