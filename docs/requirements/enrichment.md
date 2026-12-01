# Enrichment: summaries, topics and embeddings

Everything AI does happens here, during ingestion, precomputed once per document — never at
query time (principle 2). Implementation: `src/ingesta/resumenes.ts`,
`src/comun/embeddings/{core,pool,worker,sentencias}.ts`, `src/comun/text-chunks.ts`.

Tests named below live in `src/__tests__/embedding-model.test.ts` unless another file is given.

## Requirements

### Summaries and topics

- **R-139 — A plain-language, neutral summary per norm.** `--resumenes` writes, for each norm
  without a summary (or whose text is newer than it), a summary that describes what the norm
  regulates, without interpreting it or giving advice (principle 4), and 1–3 topics.
- **R-140 — Topics come from a closed list.** Topics are branches of Uruguayan law from a fixed
  list (`RAMAS`: labor, criminal, civil, tax, family…); anything the model returns outside the
  list is discarded, so topics never drift into free keywords. Summary and topics feed the norm's
  search vector with weight B, and topics allow filtering by branch.
- **R-141 — Two providers, both offline from the user's point of view.** Gemini
  (`gemini-2.5-flash`, structured JSON output) by default, or a local Ollama model with
  `RESUMENES_PROVIDER=ollama`. Without `GEMINI_API_KEY` for Gemini, the job warns and does
  nothing; it is never fatal.
- **R-142 — Within the free quota.** With Gemini: one call every 6.5 s (under 10 per minute), at
  most 240 per run (under 250 a day), up to four retries with backoff; a 429 after all retries
  means the daily quota is spent, and the run stops cleanly to continue the next day. A run can
  also be time-boxed (`--minutos`). Failed norms are retried on the next run.
- **R-143 — New summaries are embedded right away.** After summarizing, the run embeds
  "Ley N: título\nresumen" into the norm's vector (the semantic branch of
  [search-laws.md](search-laws.md)). A full run (without `--limite`) mails a progress report.

### Embeddings

- **R-144 — Local embeddings, the e5 convention.** Articles, norm summaries and ruling chunks are
  embedded locally with `multilingual-e5-small` (384 dimensions, CPU), documents prefixed
  `passage:` and queries `query:`, texts cut to a maximum length. `--embeddings` and
  `--embeddings-sentencias` compute the missing ones, incrementally and resumably; at query time
  only the query is embedded, in a pool of worker threads (`EMBED_WORKERS`).
- **R-145 — Bounded batches.** A call to the model takes at most `EMBED_BATCH` texts (default 16;
  zero, negative, empty or non-numeric values fall back to 16, they never mean "no limit"),
  because the runtime keeps memory for every new batch shape and never frees it. Output vectors
  keep the input order. An empty input makes no call.
- **R-146 — Rulings are embedded in chunks.** A ruling's text is split into chunks of at most
  `maxChars`: by paragraph, cutting a giant paragraph or sentence hard when needed, merging a
  small last chunk into the previous one when it fits (never a small middle one), never leaving
  empty chunks and never losing content. Chunks are written in order with their embedding, plus
  one embedding for the ruling's summary. A ruling whose text changed is re-chunked without
  duplicates; running twice reprocesses nothing; a failing ruling does not stop the others;
  `--dry-run` writes nothing and still ends.

## Acceptance criteria

- **CA-241** (R-140) — Given topics outside `RAMAS`, then they are discarded.
  *No test yet.*
- **CA-242** (R-141) — Given no `GEMINI_API_KEY`, then the job warns and exits without error.
  *No test yet.*
- **CA-243** (R-142) — Given a 429 after every retry, then the run stops and keeps what it did.
  *No test yet.*
- **CA-244** (R-143) — Given new summaries, then their norm vectors are computed in the same run.
  *No test yet.*
- **CA-245** (R-144, R-145) — Given an empty input, then the model is not even loaded; the e5 model
  is loaded once per process, with mean pooling and normalized vectors, cached in `HF_CACHE_DIR` or
  the user's home; a batch at the maximum makes one call; a larger one sequential calls of at most
  the maximum, output order matching input; the prefix is applied and the text cut.
  *Covered by:* `embed` (nine cases).
- **CA-246** (R-145) — Given `EMBED_BATCH` unset, `"32"`, `"32abc"`, `"4.5"`, `"0"`, `"-5"`,
  `"banana"` or `""`, then 16, 32, 32, 4, 16, 16, 16 and 16; given `"4"` and ten texts, then calls
  of 4, 4 and 2.
  *Covered by:* `parseBatchSize` (eight cases), `embed › takes the maximum batch size from EMBED_BATCH`.
- **CA-247** (R-144) — Given the worker pool, then it really starts (`estadoPool() === 'activo'`)
  without asking for inference.
  *Covered by:* `embeddings-pool.test.ts`.
- **CA-248** (R-146) — Given an empty or whitespace-only text, then no chunks; a short text, one;
  long paragraphs, several of at most `maxChars`, none empty.
  *Covered by:* `text-chunks.test.ts › splitIntoChunks › empty input`, `› paragraphs`.
- **CA-249** (R-146) — Given a giant paragraph or a giant sentence without periods, then they are
  cut; a small last chunk is merged when it fits, kept when it does not; a small middle chunk is
  not merged; content is preserved; odd separators make no empty chunks.
  *Covered by:* `text-chunks.test.ts › splitIntoChunks › a paragraph longer than the limit`, `› a small last chunk`.
- **CA-250** (R-146) — Given a ruling, then its chunks are written in order with the right text
  and embedding, also across sub-batch edges.
  *Covered by:* `embeddings-sentencias.int.test.ts › escribe los chunks en orden…`.
- **CA-251** (R-146) — Given a changed text, then it is re-chunked without duplicates; two runs
  in a row, then nothing is reprocessed.
  *Covered by:* `embeddings-sentencias.int.test.ts › re-chunkea cuando el texto cambia…`, `› es idempotente…`.
- **CA-252** (R-146) — Given one failing ruling, then the others are processed and counted; given
  `--dry-run`, then the cursor advances, the run ends and nothing is written.
  *Covered by:* `embeddings-sentencias.int.test.ts › aísla el error de una sentencia…`, `› dry-run…`.
