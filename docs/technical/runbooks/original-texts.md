# Runbook: filling `(*)` articles with their original text

Repealed or replaced articles appear in IMPO's updated text as `(*)`; their real text lives in a
separate "original" document (see [ingestion.md](../ingestion.md)). This procedure fills them on
a deployment that has many pending — for example a first deployment, or after a parser fix. It
describes the steps; run them by hand on the host, in order, checking each one.

Measured in July 2026, for scale: about 31,000 `(*)` articles in about 6,000 norms, about 2,200
norms with **all** their articles empty, and about 20,700 articles with a recoverable
`TEXTO ORIGINAL` note.

## 1. Deploy the code

Deploy as any other change. The migrations it needs (`raw_impo_textos_originales`,
`leyes_articulos.origen_texto`) run on their own when the API starts.

## 2. Fetch the original documents

```bash
npx tsx src/ingesta/index.ts --textos-originales
```

Downloads the pending documents (deduplicated per document), three at a time — a few hours for a
first run. It **only inserts** into `raw_impo_textos_originales`: searches are not affected while
it runs. It is resumable; if it stops, run it again.

Check when it ends:

```sql
SELECT estado, count(*) FROM raw_impo_textos_originales GROUP BY estado;
```

If there are many `error` rows, read `error_msg` before going on: a transient network problem
heals on the next run, a systematic pattern is worth investigating first.

## 3. Normalize only the affected norms, at night

```bash
npx tsx src/ingesta/index.ts --normalizar --solo-vacios
```

Reprocesses only the norms that have a pending `(*)` article — not the whole corpus. This matters
because normalizing a norm deletes and reinserts its articles, which clears their embeddings;
limiting it to the affected norms avoids re-embedding everything. Each norm is its own short
transaction, so writes elsewhere are not blocked. Run it in the night window, away from daytime
traffic.

## 4. Re-embed the articles

```bash
nice npx tsx src/ingesta/index.ts --embeddings
```

Resumable (only articles with `embedding IS NULL`); `nice` keeps it from competing with the API.

## 5. Invalidate summaries written over empty texts

Norms whose articles were **all** `(*)` got a summary written over an empty text. Clear it so the
nightly summaries job writes a new one over the filled text:

```sql
UPDATE leyes SET resumen = NULL
WHERE fuente_id IN (
  SELECT fuente_id FROM leyes_articulos
  GROUP BY fuente_id
  HAVING bool_and(origen_texto = 'original')
);
```

The summaries job picks up every norm with `resumen IS NULL` on its own.

## If a full normalization is planned anyway

`--normalizar --full` reprocesses (and clears the embeddings of) the whole corpus. If one is
planned, run `--textos-originales` **before** it, so the full run fills the `(*)` articles in the
same pass and step 3 is not needed.
