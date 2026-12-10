# Deployment

Only the API runs in a container. The ingestion jobs and PostgreSQL run on the host. The
frontend deploys separately (Vercel, from `uruleyes-frontend`).

## The API container

`Dockerfile` + `docker-compose.yml` + `deploy.sh`. One compose file serves every environment
through an env file (`--env-file .env.prod`, `.env.prep`), which sets at least:

| Variable | Purpose |
|---|---|
| `ENV_NAME` | Names the Compose project and the container (`uruleyes-${ENV_NAME}`) |
| `PORT` | Published on `127.0.0.1` only; a reverse proxy or tunnel exposes it |
| `DATABASE_URL` | Each environment has its own database |
| `CORS_ORIGIN` | The frontend's origin(s) |
| `EMBED_WORKERS` | Worker threads for query embeddings (fewer = less CPU, more latency) |
| `ADMIN_KEY`, `CLIENT_SECRET` | Admin key, client deterrent secret |
| `FEEDBACK_SALT` | IP hash salt, **required**: the API does not start if it is missing or empty. Changing it orphans the stored hashes unless they are rehashed (`scripts/rehash-ip-hashes.ts`) |
| `MEM_LIMIT`, `CPUS` | Hard caps so the container can never choke the host |
| `DOCKER_SUBNET` | A **fixed** subnet for the environment's network |
| `RESTART_POLICY` | `unless-stopped` in production |

Search knobs (`BUSCAR_*`, `MAX_*`, `CACHE_*`, see [search.md](search.md)) are passed through when
set. `GEMINI_API_KEY` and the SMTP variables are **not** passed: the API never reads them, only the
host jobs do.

Why some details matter:

- **The top-level `name: uruleyes-${ENV_NAME}`.** Without it, two env files share one Compose
  project (derived from the folder) and one service name (`api`); Compose identifies containers
  by project + service, so starting one environment silently removes the other's container.
- **The fixed subnet.** The database host authorizes the container by source subnet
  (`pg_hba.conf`, the firewall). A subnet that changes on every `--build`/`down`/`up` would break
  database access silently.
- **`host.docker.internal:host-gateway`.** PostgreSQL stays on the host (pgvector is built from
  source there); on Linux that hostname is not automatic as on Docker Desktop, and through
  `host-gateway` it always resolves to the `docker0` gateway, whatever bridge network the
  container is on.
- **Migrations at start.** `server.ts` runs the migrations before listening, so a new empty
  database gets its schema on the first boot.

`deploy.sh prod` pulls, builds, starts a **canary** container on another port, smoke-tests it
(`/health` and a real search, which forces the embedding model to load), and only then replaces
the running container — rolling back if the smoke test fails. `deploy.sh prep` builds and starts
without a canary.

### Continuous deployment

`.github/workflows/ci.yml` runs the tests on every push and pull request, scans the history for
secrets, and on `main` joins the tailnet with a Tailscale OAuth client (`TS_OAUTH_CLIENT_ID`,
`TS_OAUTH_CLIENT_SECRET`) and runs `deploy.sh prod` over SSH on the repository variable
`DEPLOY_SSH_TARGET` (`user@host`).

## Host prerequisites (one-time)

- PostgreSQL with `unaccent`, `pg_trgm`, `fuzzystrmatch` and pgvector (`git clone
  https://github.com/pgvector/pgvector && make && sudo make install`; it is not in every
  distribution's repositories).
- PostgreSQL `listen_addresses` includes the `docker0` gateway and each environment's subnet
  gateway; `pg_hba.conf` authorizes each environment subnet (it matches the source address); the
  firewall allows 5432 from those subnets only.
- **After upgrading the PostgreSQL package, restart PostgreSQL.** A running server of the old
  minor version with the new version's libraries on disk fails to load them (`plpgsql.so:
  undefined symbol`), and every `DO $$ … $$` block — the migrations use them — fails: every CLI
  command, and the API on its next start. It happened on 2026-12-01.

## Host jobs (cron)

The ingestion CLI runs on the host from the deployed checkout, never in the container. A typical
schedule (in the server's time zone, `America/Montevideo`):

| When | Command |
|---|---|
| Nightly | `--resumenes --minutos=N` (summaries within a time box, after the provider's quota resets) |
| Early morning | `--diario` (full run with the mail) |
| Every 2 h during the day | `--diario --solo-novedades` (quiet unless something is new) |
| Once a day | `--sugerencias --min-personas=1` (candidates for the moderation panel) |
| Long backfills | `--sentencias` through the `deploy/uruleyes-sentencias.service` systemd unit (resumable, restarts on failure, memory and CPU caps) |

> **Gotcha:** a systemd unit copied to `/etc/systemd/system` does not follow the repository.
> When paths change (as when the code moved out of `Scrapper/`), copy the updated unit again and
> `systemctl daemon-reload`, or it keeps failing — the case-law backfill failed every 5 minutes
> for two months because of this.

Job output goes to log files under `~/.local/share/`. The mail is a notice: a broken SMTP never
stops a job.

## Memory and CPU knobs

| Variable | Default | Note |
|---|---|---|
| `EMBED_WORKERS` | 2 | Query-embedding worker threads in the API |
| `EMBED_BATCH` | 16 | Texts per model call; `0`, negative or non-numeric fall back to 16 (never "no limit") |
| `DB_POOL_MAX` | 25 | PostgreSQL pool size |
| `DB_STATEMENT_TIMEOUT_MS` | 15000 | Per-statement timeout |
| `DB_IDLE_TIMEOUT_MS` | 30000 | Idle connection timeout |
| `HF_CACHE_DIR` | — | Where the embedding model is cached |
