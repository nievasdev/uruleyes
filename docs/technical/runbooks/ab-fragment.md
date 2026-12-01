# Runbook: fragment A/B harness

Compares, on real queries, the highlighted `fragmento` returned by `/api/buscar/leyes` on the
current branch against `origin/main`, to check that a change highlights the term (`<b>`) in more
results without making any query worse. It is display-only: it does not measure ranking or
latency.

It was built for the change that takes the fragment from the matching article instead of the
norm's prefix: large norms (articles of hundreds of thousands of characters) returned fragments
without highlights because the match fell beyond the 8,000-character prefix given to
`ts_headline`.

## Run it

```bash
npm run eval:fragmento
```

`scripts/ab-fragmento.sh`:

1. Checks that `psql` is available and the local database `uruleyes_codigos` is reachable.
2. Reads `ADMIN_KEY` from the environment.
3. Creates a temporary worktree of `origin/main`.
4. Starts two servers, the branch on port 4001 and `origin/main` on 4002, both on
   `uruleyes_codigos`, passing `DATABASE_URL` explicitly (the worktree has no `.env`).
5. Waits for both `/health`, runs `scripts/eval-fragmento.ts` against both and propagates its exit
   code.
6. Always cleans up (servers, worktree) through a `trap`.

`uruleyes_codigos` is a local replica of the production corpus **including the codes** (Civil,
Penal, General del Proceso…), which the query set needs.

## Reading the numbers

- **highlighted / considered per query**: of the top `EVAL_TOP_K` results (default 5), how many
  have `<b>` in their fragment.
- **conArticulo**: how many came from an article (`articulo` not null) instead of the prefix.
- **A/B comparison**: per query, whether the branch highlighted more, fewer or the same.
- **order**: whether both sides returned the same `fuente_id`s in the same order. The harness
  checks it: if the order changed, the two sides show fragments of different results and the
  comparison is meaningless.

## Acceptance

**No query gets worse** — not the average, every query.

| Exit code | Meaning |
|---|---|
| 0 | Green: deployable |
| 1 | Some query highlighted fewer results: do not deploy without reviewing |
| 4 | The order changed between A and B: the change is no longer display-only (more urgent than 1) |
| 2 | Environment not ready (no `psql`, no database, no `origin/main`) — not a result |
| 3 | The harness started but did not finish (a server did not start, a 429, a network error) — not a result |

## Known limitation

Since the promotion of the norm named by its full title exists, comparing against a base without
it changes the order (exit 4), and the metric scores that promotion as a regression **by
construction**: a promoted norm's fragment comes from its prefix, often without a highlight, which
is the desired behavior. Before reverting code because of a red result, look at what changed.

## Latency is not measured here

Two servers at once each hold ~2.4 GB of RSS (onnxruntime's memory arenas, see `EMBED_BATCH` in
[deployment.md](../deployment.md)) and compete for memory: the roles flipped mid-run
(A = 300 ms / B = 150 ms, then A = 40 ms / B = 400 ms). Measure latency ad hoc with `psql` and
`EXPLAIN (ANALYZE, TIMING OFF)` on each variant of the detail SQL, copied from the code at that
moment; discard the first (cold) run and alternate the order between runs.

## Where the queries come from

`src/eval/consultas-fragmento.ts`: the 25 most used queries of the production search log
(2026-07-16 → 2026-08-09, endpoint `leyes`) that had **three or more distinct hashed IPs** (one or
two users with many repeats is almost always testing), plus 3 queries from a demo script that
motivated the fix. The most frequent **raw** query of each group is used, not the normalized key
(which reorders words). To regenerate it, run on the server:

```sql
SELECT q_normalizada, count(*) AS veces, count(DISTINCT ip_hash) AS usuarios
FROM busquedas_log WHERE endpoint = 'leyes' AND q_normalizada <> ''
GROUP BY 1 HAVING count(DISTINCT ip_hash) >= 3 ORDER BY 3 DESC, 2 DESC;
```
