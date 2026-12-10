<p align="center">
  <a href="https://uruleyes.com">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo-dark.svg">
      <img src="docs/assets/logo.svg" alt="Uruleyes" width="120">
    </picture>
  </a>
</p>

<h1 align="center">Uruleyes</h1>

<p align="center">
  <strong>Buscador de legislación y jurisprudencia uruguaya</strong><br>
  The search engine behind <a href="https://uruleyes.com">uruleyes.com</a>: scrapers, an enrichment pipeline and a read-only API.
</p>

<p align="center">
  <a href="LICENSE"><img alt="License: AGPL-3.0" src="https://img.shields.io/badge/license-AGPL--3.0-1c2c40"></a>
  <img alt="Node 22" src="https://img.shields.io/badge/node-22-9C7A24">
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-strict-1c2c40">
  <img alt="PostgreSQL + pgvector" src="https://img.shields.io/badge/PostgreSQL-pgvector-9C7A24">
</p>

---

## What it does

Uruleyes lets lawyers search Uruguayan **laws, decrees, their articles and case law** in plain
Spanish — "despido por embarazo", "ley 19.580 art. 5", "decreto 242/2021" — and get the relevant
norm, article or ruling first.

- **Ingestion** — scrapers for the Parliament, IMPO and the national case-law database (BJN), run
  daily, normalized into one data model.
- **Enrichment** — plain-language summaries and local embeddings for semantic search.
- **Hybrid search** — full-text and semantic ranking fused together, plus curated levers
  (synonyms, aliases, featured results) and a query interpreter that understands citations.
- **Read-only API** — Express, rate-limited and cached; the web app
  ([uruleyes.com](https://uruleyes.com)) is a separate repository that only talks to it over HTTP.

## Quick start

Requirements: **Node 22** and **PostgreSQL** with `pgvector`, `unaccent`, `pg_trgm` and
`fuzzystrmatch`.

```bash
npm install && git config core.hooksPath .githooks
cp .env.example .env      # set DATABASE_URL and a private FEEDBACK_SALT
npx tsx src/api/main.ts   # the API on PORT (default 4000); migrations run on start
```

Data is loaded with the ingestion CLI (`npx tsx src/ingesta/index.ts <flags>`); every source and
flag is described in [`docs/technical/ingestion.md`](docs/technical/ingestion.md).

## Tests

```bash
./test-all.sh          # typecheck + lint + knip + unit tests
./test-all.sh --int    # + integration tests against an ephemeral PostgreSQL
```

Every change is test-driven, and mutation testing (Stryker) keeps the tests honest. See
[`docs/technical/testing.md`](docs/technical/testing.md).

## Documentation

| | |
|---|---|
| [Architecture](docs/technical/architecture.md) | How the pieces fit: vertical slices, ports and adapters |
| [Data model](docs/technical/data-model.md) | Tables, and where each one comes from |
| [Search](docs/technical/search.md) | Query interpretation, hybrid ranking and levers |
| [Ingestion](docs/technical/ingestion.md) | Sources, the daily run and the CLI |
| [Requirements](docs/requirements/README.md) | What the system does (`R-xx`) and how it is verified (`CA-xx`) |
| [Deployment](docs/technical/deployment.md) | Docker, the host and the runbooks |

## Contributing

Contributions are welcome — read [CONTRIBUTING.md](CONTRIBUTING.md) first. To report a
vulnerability, follow [SECURITY.md](SECURITY.md) instead of opening a public issue.

## License

[GNU Affero General Public License v3.0](LICENSE). If you run a modified version as a network
service, you must offer its source to its users.
