# Runbook: unattended case-law backfill (BJN)

Runs the backfill of about 100,000 rulings from the Judiciary's public case-law database
(`--sentencias` + `--normalizar-sentencias` + `--embeddings-sentencias`) unattended, for 2.5–4
days. It describes the steps; run them by hand on the host.

The pieces:

- `src/ingesta/sentencias/bjn.ts` — the circuit breaker (`MAX_MESES_ERROR_CONSECUTIVOS = 5`): if
  five months in a row end in error, the whole process stops with a non-zero exit code instead of
  hammering the site with a systematic failure (a changed JSF form, a broken session, a block on
  the Judiciary's side).
- `scripts/sentencias-backfill.sh` — the orchestrator: batch after batch it scrapes, normalizes,
  embeds and mails, until two batches in a row bring nothing new.
- `deploy/uruleyes-sentencias.service` — the systemd unit, with hard CPU, memory and I/O limits.

## The hard requirement

The search API, on the same machine, **must not die**, whatever happens here. That is why the
unit has `MemoryMax`/`MemoryHigh` (without them the kernel's OOM killer picks the largest process,
which is PostgreSQL — killing search) and `CPUQuota`, `IOWeight` and `Nice` (leaving cores and
I/O free for the API under real traffic). The unit's comments explain each limit.

## Install and start

```bash
sudo cp deploy/uruleyes-sentencias.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now uruleyes-sentencias.service
```

`enable --now` starts it now and on every boot (the backfill can outlast the server's uptime).

> **Copy the unit again whenever it changes in the repository.** The installed copy does not
> follow the repository: when paths changed, an old copy kept failing every 5 minutes for two
> months.

## Watch progress

```bash
journalctl -u uruleyes-sentencias.service -f      # live
journalctl -u uruleyes-sentencias.service -n 200  # last lines
systemctl status uruleyes-sentencias.service      # state and last exit code
npx tsx src/ingesta/index.ts --reporte-sentencias # snapshot with % of the corpus and ETA
```

```sql
SELECT estado, count(*) FROM raw_bjn_sentencias GROUP BY estado;          -- downloaded vs error
SELECT count(*) FROM sentencias;                                          -- normalized
SELECT count(DISTINCT sentencia_id), count(*) FROM sentencias_chunks;     -- embedded, chunks
SELECT estado, count(*) FROM scraper_estado
 WHERE scraper_nombre = 'sentencias-bjn' GROUP BY estado;                 -- months
SELECT año AS periodo, error_msg FROM scraper_estado
 WHERE scraper_nombre = 'sentencias-bjn' AND estado = 'error' ORDER BY periodo;
```

## Stop and resume

```bash
sudo systemctl stop uruleyes-sentencias.service
sudo systemctl start uruleyes-sentencias.service
```

Stopping is safe: at worst the current batch is cut, and every step is resumable (records and
months have their own status; normalization and embeddings are incremental), so nothing already
stored is lost or repeated. On resume, completed months are skipped — except the current and the
previous one, which are always checked again because rulings are uploaded weeks late — and
completed records within a month too.

A lock file (`/tmp/uruleyes-sentencias.lock`) prevents two runs at once; systemd releases it when
it stops the process, and a hard crash releases it when the process ends.

## What each mail means

Each mail (`Uruleyes · Jurisprudencia — N bajadas, M normalizadas (P% del corpus)`) is a
**snapshot** of the totals, not the batch's delta, sent after each batch — several a day:
downloaded records, normalized rulings (should stay close to downloaded; a growing gap means
normalization is lagging or failing), rulings with embeddings and chunks, and months completed
versus in error out of about 500. A final mail after two batches without new records marks the
end; the service can then be disabled.

## If the circuit breaker trips

The service shows as failed (and retries after `RestartSec=300`): five months in a row failed,
almost certainly something systematic on the site's side.

1. `journalctl -u uruleyes-sentencias.service -n 300` — the exact error and how many months failed.
2. The `error_msg` of the last months in `scraper_estado` (query above).
3. Usual suspects (see the gotchas in `bjn.ts`): the site changed a JSF `j_id`, the session or
   `ViewState` handling changed, or it started blocking the User-Agent or the server's IP.
4. Try one month by hand: `npx tsx src/ingesta/index.ts --sentencias --solo-mes=2024-06 --limite=5`.
5. Once fixed, systemd retries on its own; `sudo systemctl restart …` forces it sooner.
6. If it cannot be diagnosed quickly, stop the service: everything downloaded stays, and resuming
   later repeats nothing.
