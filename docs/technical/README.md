# Technical documentation

How the Uruleyes backend is built and run. **What** it does is in
[`../requirements/`](../requirements/README.md); this folder explains **how**.

Start with the architecture, then go to the topic you need:

| Document | What it covers |
|---|---|
| [architecture.md](architecture.md) | Layout of the code, data flow, the boundary with the frontend, the design pattern |
| [data-model.md](data-model.md) | Every PostgreSQL table and what writes and reads it |
| [search.md](search.md) | Search principles, the query pipeline, ranking, and every tuning knob |
| [ingestion.md](ingestion.md) | Each data source, the CLI commands, data quirks, network conventions |
| [testing.md](testing.md) | Test suites, quality tools, git hooks, evaluation harnesses |
| [deployment.md](deployment.md) | The API container, host jobs, PostgreSQL with pgvector, configuration |
| [runbooks/](runbooks/) | Step-by-step procedures for one-off operations |

These documents are updated **in the same commit** as the code they describe.

A note on names: most identifiers, tables, columns, CLI flags and JSON fields are still in
Spanish (`leyes`, `buscarNormas`, `--solo-año`, `fragmento`). The refactor is moving code to
English; the HTTP contract and the database schema are renamed last, together with the
frontend. Where a Spanish name appears, it is the real name in the code today.
