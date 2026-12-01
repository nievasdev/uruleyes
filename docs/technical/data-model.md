# Data model

One PostgreSQL database. The schema is created and upgraded by `src/comun/migrations.ts`, which
runs at every start of the API and of every CLI command: every statement is idempotent
(`CREATE ... IF NOT EXISTS`, `ADD COLUMN IF NOT EXISTS`), so there is no separate migration step.

> **Gotcha:** because tables are created if they do not exist, old code running against a
> renamed schema silently creates the old tables again, empty, and writes there. Never let an
> older checkout (for example a cron job on a server that was not updated) run against a
> migrated database.

## Extensions and text search

- `unaccent`, `pg_trgm`, `fuzzystrmatch`: always.
- A custom text search configuration, **`spanish_unaccent`** (unaccent + Spanish stemmer), used
  by every search vector and every query, so unaccented text matches accented text. If a search
  vector predates the configuration, the migration drops and rebuilds it (about 8 s on the full
  corpus).
- `vector` (pgvector): optional. Without it the migration warns and skips the embedding columns,
  and search degrades to full-text only.

## Raw tables (stored as received)

| Table | Key | Content |
|---|---|---|
| `raw_parlamento_leyes_promulgadas` | `fuente_id` = `parlamento-ley-<N>` | Parliament's JSON row (`payload JSONB`), year asked |
| `raw_impo_textos_leyes` | `fuente_id` | IMPO "updated text" HTML of each law, `estado` |
| `raw_impo_textos_originales` | `path` | IMPO "original" documents (for `(*)` articles, annexes, treaties), `estado` |
| `raw_impo_decretos` | `impo-decreto-<n>-<año>` | Decree HTML, `numero`, `anio`, `estado` |
| `raw_impo_leyes_historicas` | `numero` (unique) | Laws before 1985, `estado` (incl. missing) |
| `raw_impo_constitucion` | `impo-constitucion-1967` | The Constitution's HTML |
| `raw_bjn_sentencias` | `bjn-<sede>-<n>-<año>[-int]` | BJN record HTML, `periodo`, `estado` |
| `scraper_estado` | `(scraper_nombre, año)` | Progress per scraper and year (or month as `AAAAMM`): `estado`, rows, error, last run |

HTML is decoded from ISO-8859-1 to UTF-8 before storing; that is the only transformation. Rows
are upserted, so reruns never duplicate.

## Search tables

**`leyes`** — one row per norm (law, decree, the Constitution, codes): `fuente_id`,
`numero_ley`, `tipo_norma` (`ley`, `decreto`, `constitucion`), `anio_norma`, `titulo`,
promulgation and publication dates, `firmantes`, `texto_completo`, `acceso` (`completo`,
`sin_acceso`, `sin_texto`), `vigencia` (`vigente`, `derogada`) and `derogada_por`, `resumen`,
`temas` (array) and `temas_texto` (a flat copy, because the array cannot feed a generated
column), `fecha_resumen`, `fecha_normalizacion`, and `embedding vector(384)` of
"Ley N: título\nresumen". Search vector `tsv` (generated): title **A**, summary and topics **B**,
full text **C**; GIN index.

**`leyes_articulos`** — one row per article: `fuente_id`, `ordinal`, `numero` (`1`, `Único`,
`11 (Anexo)`, `5 bis`…), `texto`, `notas`, `origen_texto` (`actualizado` or `original`),
`derogado_por`, `embedding vector(384)` (HNSW, cosine). Search vector over the text.

**`busqueda_vocabulario`** — the corpus words (4–30 letters, unaccented) with a trigram index,
for typo correction. Refreshed at the end of every normalization.

**`sentencias`** — one row per ruling: number, year, court (`sede`), `tipo` (`DEFINITIVA`,
`INTERLOCUTORIA`), `importancia` (`ALTA`, `MEDIA`, `BAJA`), date, IUE, procedure, subjects,
signatories, drafters, thesaurus descriptors (and a flat copy), summary, text, embedding.
Search vector: summary and descriptors **A**, procedure **B**, text **C**.

**`sentencias_citas`** — normative citations found in each ruling: `tipo_norma` (`ley`,
`decreto`, `decreto_ley`, `codigo`, `constitucion`), number, year, code, article, original text.
The bridge between case law and legislation.

**`sentencias_chunks`** — ruling text chunks with their embeddings.

## Usage and curation tables

| Table | Written by | Read by |
|---|---|---|
| `busquedas_log` | every public search (fire-and-forget) | admin panel, suggestion mining |
| `eventos_navegacion` | `POST /api/eventos` (click, dwell, informe) | admin panel, suggestion mining (anchors) |
| `feedback_relevancia` | `POST /api/feedback` (proposals, `estado`, `votos`, `q_embedding`) | search boost, admin moderation |
| `feedback_votos` | `POST /api/feedback` (one row per hashed IP + query + norm) | vote deduplication |
| `sugerencias_query` | suggestion mining, the local model, admin | search (approved only), admin |
| `destacados` | admin | `/api/buscar/leyes` |
| `sinonimos` | admin | query interpretation (in memory) |
| `alias_leyes` | admin (to a law number **or** a `fuente_id`) | query interpretation (in memory) |

`feedback_relevancia` is unique on `(q_normalizada, fuente_id, COALESCE(articulo_id, 0))` — an
expression index, because `articulo_id` is nullable and `NULL` never equals itself in a plain
unique constraint.

Every `ip_hash` is `sha256(ip + FEEDBACK_SALT)`; raw IPs are never stored.
