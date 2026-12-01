# Requirements

What the Uruleyes backend does, written as requirements and acceptance criteria. These
documents describe the system **as it behaves today**: the refactor must keep every one of
them true, so they are the specification the refactor is checked against.

## Conventions

- **R-xx — requirement**: something the system does. Short, testable, no implementation
  detail unless the detail *is* the requirement (e.g. "never fuzzy").
- **CA-xx — acceptance criterion** (*criterio de aceptación*): a concrete check in
  Given / When / Then form, saying which requirements it verifies.
  > **CA-01** (R-01) — Given `ley 19.889`, then the law filter is `19889` and no text remains.

  The IDs in parentheses are the requirements the criterion verifies.
- IDs are **unique across all files and never reused or renumbered**. A removed requirement
  keeps its ID, marked *(removed)*. New ones take the next free number.
- **Covered by** names the test that checks the criterion (`file › test title`), or says
  **no test yet**. The criteria without a test are the characterization tests to write before
  the code they describe is refactored.
- User-facing strings stay in Spanish, quoted as the user sees them.

## Areas

| File | Area | IDs |
|---|---|---|
| [query-interpretation.md](query-interpretation.md) | How a query is read: identifiers, dates, synonyms, typos, aliases | R-01–R-15 · CA-01–CA-34 |
| [search-laws.md](search-laws.md) | `GET /api/buscar/leyes` | R-16–R-30 · CA-35–CA-62 |
| [search-articles.md](search-articles.md) | `GET /api/buscar/articulos` (hybrid FTS + semantic) | R-31–R-40 · CA-63–CA-80 |
| [search-case-law.md](search-case-law.md) | `GET /api/buscar/sentencias` | R-41–R-46 · CA-81–CA-90 |
| [ranking-levers.md](ranking-levers.md) | Curated levers: relevance feedback, featured norm, suggestions | R-47–R-62 · CA-91–CA-120 |
| [reading-api.md](reading-api.md) | Reading laws, case law and raw data | R-63–R-72 · CA-121–CA-136 |
| [admin.md](admin.md) | Internal admin API (`/api/admin/*`) | R-73–R-86 · CA-137–CA-160 |
| [api-protection.md](api-protection.md) | Client secret, rate limits, back-pressure, cache, CORS, errors | R-87–R-96 · CA-161–CA-176 |
| [analytics-privacy.md](analytics-privacy.md) | Search log, navigation events, IP hashing | R-97–R-102 · CA-177–CA-186 |
| [ingest-laws.md](ingest-laws.md) | Laws: Parliament listing, IMPO texts, originals, annexes, normalization | R-103–R-122 · CA-187–CA-216 |
| [ingest-decrees.md](ingest-decrees.md) | Executive decrees from IMPO | R-123–R-128 · CA-217–CA-224 |
| [ingest-case-law.md](ingest-case-law.md) | Case law from the Judiciary's database (BJN) | R-129–R-138 · CA-225–CA-240 |
| [enrichment.md](enrichment.md) | Summaries, topics, embeddings | R-139–R-146 · CA-241–CA-252 |
| [daily-run.md](daily-run.md) | The daily cron chain and its mail | R-147–R-152 · CA-253–CA-260 |

ID ranges are reserved per area so that each file can grow without renumbering anything; a
range that fills up continues at the next free number after the last range (CA-261 onwards),
under an "Added after the area's range filled up" heading in its file. Next free: **R-153,
CA-262**.

## Principles every area follows

These come from [`../technical/search.md`](../technical/search.md) and constrain everything
below:

1. **One PostgreSQL.** No second search engine, graph database or external vector store.
2. **No generative model at query time.** AI only runs during ingestion, precomputed.
3. **Fuzzy concepts, exact identifiers.** Synonyms, typo correction and semantic search apply
   to concepts only. Law, article and decree numbers always match exactly — returning law
   19.880 for 19.889 "because it looks similar" is a legal risk, not a UX glitch.
4. **Sources, not legal conclusions.** Results are the text of the norm plus a link to the
   official source. The product never writes an answer.
