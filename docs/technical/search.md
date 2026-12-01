# Search

The required behavior is in [`../requirements/`](../requirements/README.md)
(`query-interpretation.md`, `search-laws.md`, `search-articles.md`, `search-case-law.md`,
`ranking-levers.md`). This document explains the design behind it and how to tune it.

## Principles

Agreed in June 2026, after weighing outside advice (Elasticsearch, Neo4j, BM25, RAG) against the
project's reality — one developer, a few hours a week, one PostgreSQL. They decide what gets
built, what waits and what is discarded. **Read them before adding a search feature.**

1. **One PostgreSQL.** No second search engine, graph database or external vector store. Each
   extra system is operational surface, not search quality at this scale (tens of thousands of
   norms, hundreds of thousands of articles and rulings). PostgreSQL full-text search plus
   `unaccent`, `pg_trgm` and `pgvector` covers it.
2. **No generative model at query time.** Zero marginal cost per query, milliseconds, and
   determinism: the same query gives the same result, which lawyers value. AI runs at ingestion
   (summaries, topics, embeddings), precomputed once per document.
3. **Fuzzy concepts, exact identifiers.** Tolerance (synonyms, typo correction, semantics)
   applies only to concepts. Law, article and decree numbers always match exactly: returning law
   19.880 for 19.889 "because it looks similar" is a legal risk, not a UX glitch.
4. **Sources, not legal conclusions.** Results are the norm's text plus a link to the official
   source. No RAG that writes a "grounded answer" ("what is the deadline for a cassation
   appeal?"): that is legal advice.
5. **Every improvement is triggered by a real complaint, not anticipated.**

| Outside suggestion | Verdict |
|---|---|
| Elasticsearch / OpenSearch | No: a second engine to back up and monitor; PostgreSQL FTS is enough |
| Neo4j / knowledge graphs | No: "repeals / amends / regulates" is a relations table |
| BM25 as a goal | No: `ts_rank` is enough; the strong case (search by number) is an `if`, not an algorithm |
| RAG that writes answers | No: it crosses into legal advice (principle 4) |
| Embeddings | Yes, later — and they came when real queries needed them, via pgvector |

## The query pipeline

1. **Interpretation** (`src/api/buscar/interpretar.ts`, pure). Extracts identifiers first (law,
   article, decree, the Constitution, aliases), so nothing later can blur them. Then dates
   (relative ranges), filler words (a curated list — when in doubt a word stays, because losing a
   legal term is worse than some noise), synonyms (colloquial → legal, each token OR-ed with its
   synonyms), and typo correction for tokens missing from the corpus vocabulary (trigram
   similarity ≥ 0.3, ties broken by `dmetaphone`, then Levenshtein, similarity and length; the
   corrected token goes through synonyms again). Explicit syntax (quotes, `OR`, `-term`) skips
   synonyms and goes through `websearch_to_tsquery` as typed.
2. **Full-text cascade.** AND of every term; if nothing matches, OR, ranked by `ts_rank`; for a
   quoted phrase that matches nothing, the query is re-interpreted without the quotes and the
   cascade runs again (`modo: "sin_comillas"`). A filter-only query skips text search.
3. **Semantic branch** (`pgvector`, HNSW, cosine). The query is embedded locally (~10 ms, CPU)
   with the same e5 model used at ingestion. Candidates under the similarity floor are dropped.
4. **Fusion.** Reciprocal Rank Fusion (`src/api/buscar/ranking.ts`, `fusionarRRF`, pure), with
   the semantic branch weighted below full-text so it complements word matches instead of
   competing with them.
5. **Adjustments**, all multiplicative on the fused score: repeal penalty (× 0.5, never in
   `filtros` mode), approved feedback boost (≤ × 1.5), code alias boost (× 3 on articles), the
   amending-norm penalty (off by default). Then promotions that reorder: the norm named by its
   full title, then the code named by its alias.
6. **Details**: one query for the page's fields and the highlighted fragment (`ts_headline`),
   chosen from the matching article, current articles first.

### Why the semantic branch is weak on purpose

`multilingual-e5-small` compresses similarities: for "despido indirecto" the relevant article
scores 0.863 and budget-law noise 0.858. The floor (0.85) only removes distant candidates; it
cannot separate the close ones. So the branch weighs half of full-text for articles, and a
quarter for norms — norm embeddings come from summaries, and only part of the corpus has a
summary yet, so a higher weight would favor recent, summarized but peripheral laws over the
central ones (measured: with 0.5 the Urban Leases law fell out of the top 5 for
"arrendamiento"; with 0.25 it is back). Raise the norm weight as summary coverage grows.

### Why repealed norms are penalized and not excluded

A very relevant repealed norm must still appear (historical cases), just below comparable current
ones; the UI marks it. Asked for by number, it is returned untouched.

### Why the curated levers are moderated

Without accounts or any cost per vote, an automatic boost is trivially gamed (spam, rival firms,
jokes). Moving quality control from the vote to the approval — one trusted admin who sees the
query, how often it was searched and the proposed norm — is far cheaper than detecting fake votes.

### The normalized key and the semantic match of levers

Feedback, featured norms and suggestions are keyed by `normalizarParaFeedback(q)`: the conceptual
tokens, unaccented, deduplicated and sorted. Feedback and featured norms also match paraphrases
by cosine ≥ 0.92 between embeddings of **normalized keys**. Both sides must embed the same
representation: comparing a stored key embedding with the embedding of the conceptual text
degrades similarity and silently stops triggering — and integration tests cannot see it, because
the test embedding mock returns the same vector for every text. Measured on a production replica
around "recibo de sueldo": useful paraphrases at 0.9208–0.9547, unrelated controls at
0.8350–0.8678. The noise floor is high, so cover more phrasings by curating keys, not by lowering
the threshold.

> **Gotcha:** the memoized key vector is declared before the first call that uses it. A `let`
> in the temporal dead zone throws a `ReferenceError` inside a try/catch, which silently degrades
> to "no boost".

## Tuning knobs

All read from the environment, with these defaults:

| Variable | Default | Effect |
|---|---|---|
| `BUSCAR_CANDIDATOS_FTS` | 200 | Full-text candidate window (both endpoints) |
| `BUSCAR_CANDIDATOS_SEMANTICA` | 50 | Semantic candidates for articles |
| `BUSCAR_UMBRAL_SIM_SEMANTICA` | 0.85 | Cosine floor for articles |
| `BUSCAR_PESO_RAMA_SEMANTICA` | 0.5 | Semantic weight in RRF for articles (full-text weighs 1) |
| `BUSCAR_CANDIDATOS_SEMANTICA_LEYES` | 50 | Semantic candidates for norms |
| `BUSCAR_UMBRAL_SIM_SEMANTICA_LEYES` | 0.85 | Cosine floor for norms |
| `BUSCAR_PESO_RAMA_SEMANTICA_LEYES` | 0.25 | Semantic weight in RRF for norms |
| `BUSCAR_RRF_K` | 60 | RRF constant |
| `BUSCAR_PROMOVER_TITULO_EXACTO` | 1 | Promote the norm named by its full title (0 turns it off) |
| `BUSCAR_PENALIZACION_MODIFICATORIA` | 1.0 | Factor for amending norms (1 = off) |
| `BUSCAR_UMBRAL_SIM_DESTACADO` | 0.92 | Cosine threshold for the featured norm |
| `MAX_BUSQUEDAS_POR_MINUTO` | 30 | Searches per IP per minute |
| `MAX_INFLIGHT_BUSQUEDA` / `MAX_INFLIGHT_LEY` | 150 / 200 | In-flight caps (503 over them) |
| `CACHE_BUSQUEDA_TTL_MS` | 60000 | In-memory search cache |
| `CACHE_BUSQUEDA_MAXAGE_S` / `CACHE_BUSQUEDA_SMAXAGE_S` | 60 / 7200 | Browser / CDN cache of search responses |
| `CACHE_LEY_TTL_MS` | 300000 | In-memory cache of norm and ruling pages |

Fixed in code: repeal penalty 0.5, feedback similarity 0.92, feedback boost
`1 + min(0.5, ln(1 + votes) × 0.35)`, code alias boost 3.

Measure before and after a change with the evaluation harnesses ([testing.md](testing.md)):
the golden set for ranking, the fragment A/B for highlighting.

## Roadmap (only on real complaints)

1. Keep growing the synonym dictionary from failed searches in the log.
2. Tune the RRF weights and floors with real use.
3. **Near-stopwords with weights.** Very frequent legal words ("pago", "plazo", "contrato") weigh
   as much as discriminating ones ("arrendamiento", "desalojo"), which drags in budget laws.
   Options when it hurts: a curated list with weight D, or `ts_rank_cd` with density
   normalization.
4. **Stemmer artifacts in legal word families.** `arrendador`, `arrendamiento` and `arrendar`
   share the stem `arrend` (`arrendatario` does not), so the synonym "arrendamiento" for
   "alquiler" also matches the opposite party. Rule for curating synonyms: opposite parties of a
   legal relation (landlord/tenant, employer/worker) are never synonyms.
5. **An intent classifier** — probably never: it would need a model at query time (principle 2).
