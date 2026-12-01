# Contributing to Uruleyes

Thanks for your interest! Uruleyes is a search engine over Uruguayan legislation and case
law, aimed at lawyers. This repository is the **backend**: the scrapers, the normalization
and enrichment pipeline, and a read-only Express API. The web app lives in a separate
repository (`uruleyes-frontend`) and only talks to this one over HTTP.

## Language

- **Code, comments, commit messages, docs, issues and pull requests: English.**
- **Anything an end user reads: Spanish** (the product is for Uruguayan lawyers) — API
  error messages, labels, topic names and other values shown in the UI.

Much of the existing code is still in Spanish. It is being migrated; new code is written in
English.

## Prerequisites

- **Node.js 22** and **npm** (the lockfile is `package-lock.json`).
- **PostgreSQL 18** with these extensions: `unaccent`, `pg_trgm` and `fuzzystrmatch` (all in
  the standard contrib package) and [`pgvector`](https://github.com/pgvector/pgvector) (may
  need to be built from source). The migrations create the extensions and every table on the
  first run.
- `initdb` (ships with PostgreSQL) to run the integration tests against a throwaway
  database. On Debian/Ubuntu it lives outside the `PATH`, in
  `/usr/lib/postgresql/<version>/bin`; the test scripts find it there on their own.
- Optional: **Docker**, used by the pre-push hook to check that the API image builds.
- Optional but recommended: [**gitleaks**](https://github.com/gitleaks/gitleaks), used by the
  pre-commit hook to stop secrets from being committed.

## Setup

```bash
git clone <your fork>
cd uruleyes
npm install
git config core.hooksPath .githooks   # enable the versioned git hooks
cp .env.example .env                  # then set DATABASE_URL for your local PostgreSQL
```

The scraper and pipeline commands are listed in the README. To run the API locally:

```bash
npx tsx src/api/server.ts   # listens on PORT (default 4000)
```

## Tests

```bash
./test-all.sh           # typecheck + lint + unit tests
./test-all.sh --quick   # unit tests only
./test-all.sh --int     # + integration tests (ephemeral PostgreSQL via initdb, or TEST_DATABASE_URL)
```

- Unit tests (`src/__tests__/*.test.ts`) are pure: they never touch the database. A test
  enforces it (`pureza-unit.test.ts`).
- Integration tests (`*.int.test.ts`) hit the real API against a real PostgreSQL.
- Tests never call external services (Parliament, IMPO, the Judiciary's database, Gemini,
  SMTP): mock them.

Every change comes with tests, and the whole suite has to pass.

## Git hooks

| Hook | What it does |
|---|---|
| `commit-msg` | Rejects messages that do not follow Conventional Commits |
| `pre-commit` | Scans the staged changes for secrets (gitleaks), then runs `./test-all.sh` |
| `pre-push` | Integration tests, lockfile check and a Docker build of the API |

## Commit messages

[Conventional Commits](https://www.conventionalcommits.org), checked locally by the
`commit-msg` hook and in CI for every pull request:

```
<type>(<optional scope>): <description>

feat(search): filter laws by promulgation date
fix(ingest): do not retry requests rejected with 4xx
docs: explain how to run the integration tests
```

Types: `feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`, `build`, `ci`, `chore`,
`revert`. The description starts in lower case and does not end with a period.

## Pull requests

1. Fork the repository and create a branch from `main`.
2. Make your change, with tests.
3. Open a pull request against `main`. Explain what it changes and why.
4. CI runs the checks. For first-time contributors a maintainer approves the run first.
5. A maintainer reviews it. Only maintainers merge, and merging to `main` deploys.

## Being a good citizen with the data sources

The scrapers read public government sites (parlamento.gub.uy, impo.com.uy and the
Judiciary's case-law database). Keep the request rate low, never retry a request the site
rejected (4xx), and do not run a full backfill against them while developing: use
`--dry-run`, `--solo-año` / `--solo-mes` and `--limite` to work on a small slice.

## Security

Do not open a public issue for a vulnerability. See [SECURITY.md](SECURITY.md).
