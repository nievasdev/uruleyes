# Testing and quality tools

## Test suites

| Suite | Files | Database | Command |
|---|---|---|---|
| Unit | `src/__tests__/*.test.ts` | never | `npm run test:unit` |
| Integration | `src/__tests__/*.int.test.ts` | a real PostgreSQL | `npm run test:integracion:efimero` |
| Load | `loadtest/*.mjs` | a running API | `./test-all.sh --load` |

`./test-all.sh` runs typecheck, lint, knip and the unit tests; `--int` adds integration, `--quick`
runs only the unit tests. Vitest is the runner.

- **The unit suite is pure.** `pureza-unit.test.ts` walks the imports of every unit test and
  fails if one reaches `db.ts`, unless the test mocks it (`vi.mock("../db", …)`). `db.ts` throws
  on import without `DATABASE_URL`, and CI runs the unit suite without a database, so one stray
  import breaks the whole suite — it happened once.
- **Integration tests run against a throwaway PostgreSQL.** `scripts/con-pg-efimero.sh` creates a
  cluster with `initdb` (no Docker, no privileges), exports `TEST_DATABASE_URL`, runs the
  command and always cleans up. On Debian/Ubuntu `initdb` lives in
  `/usr/lib/postgresql/<version>/bin`; the script finds it there. With `TEST_DATABASE_URL`
  already set, that database is used instead. The migrations create the schema on every run.
- **The embedding model is mocked** in integration tests: it returns the same vector for every
  text. Anything that depends on the *content* of an embedding (for example, that both sides of a
  comparison embed the same representation) cannot be seen by these tests — see `search.md`.
- **Each integration test file has its own database.** A globalSetup (`int-databases.mts`) builds a
  template with every migration once per run, and a setup file (`int-database.setup.mts`) clones it
  for each test file (`CREATE DATABASE … TEMPLATE`) and drops it at the end. No file can see what
  another left behind, so files pass in any order and Stryker's integration run works.
- **Some tests inside a file still depend on their order**: scenarios written as a sequence
  (vote → approve → reject → revert in `api.int.test.ts`) fail with `--sequence.shuffle`. Making
  them independent is part of each file's refactor.
- **External services are never called by tests**: Parliament, IMPO, BJN, Gemini, Ollama and SMTP
  are mocked or faked.

## Quality tools

| Tool | Command | What it enforces |
|---|---|---|
| TypeScript | `npm run typecheck` | Types (`tsc --noEmit`, `src/` only) |
| ESLint | `npm run lint` | Recommended rules, no warnings, SQL interpolation rule, clean code limits |
| knip | `npm run knip` | No unused files, exports or dependencies |
| Stryker | `MUTATE=<files> npm run mutation` | Mutation score of 100% against the unit tests |
| Stryker | `MUTATE=<files> npm run mutation:int` | Same, against the integration tests |
| gitleaks | pre-commit hook and CI | No secrets in commits or history |
| commitlint | commit-msg hook and CI | Conventional Commits |

### ESLint

Beyond the recommended rules:

- **`local/sql-no-unsafe-interpolation`** (`eslint-rules/`): forbids pasting values from `req`
  into the *text* of an SQL query instead of passing them as parameters. Interpolating fragments
  already built safely (`where`, `whereSql`, `expr`), `$${idx}` placeholders and `ALL_CAPS`
  constants is allowed.
- **Clean code limits**, as errors: complexity 5, nesting depth 2, 2 parameters, 20 lines per
  function, no magic numbers, no `console.log` (allowed in `src/ingesta/`, which prints its
  progress; tests skip the function-length rule because every `describe` is a function).
- **`LEGACY_FILES`** in `eslint.config.js` lists the files written before those limits, with the
  limits off. The list only shrinks: refactoring a file makes it comply and removes it.

### knip

`knip.jsonc` declares the entry points the package scripts do not reveal (the embedding worker,
`scripts/`, `loadtest/`). What was already unused when knip came in is listed there as
**pending decision**: each item is removed or fixed only with the maintainer's OK, and the list
only shrinks.

### Stryker

Both configs set `break: 100`, so any surviving mutant fails the run. Mutate the files a change
touches **and** the files affected by it, whole. The integration config runs one mutant at a time
(they share the database). Reports go to `reports/mutation/` (gitignored).

## Git hooks

Versioned in `.githooks/`; enable them in a fresh clone with `git config core.hooksPath .githooks`.

| Hook | Runs |
|---|---|
| `commit-msg` | commitlint |
| `pre-commit` | gitleaks on the staged changes (skipped with a warning if not installed), then `./test-all.sh` |
| `pre-push` | `./test-all.sh --int`, `npm ci --dry-run` (lockfile in sync) and a Docker build of the API |

The pre-push Docker build keeps a `uruleyes-prepush:latest` image on purpose: it holds the layer
cache. Without it a push pays a full rebuild (6+ minutes measured), long enough for GitHub to
close the idle SSH connection and fail the push. `--no-verify` skips a hook once.

## Load testing

`loadtest/` (see its README) drives the API with fixed-rate and closed-loop scenarios. What the
measurements of 2026 established, on a 4-core machine with the load generator on the same host:

- The original goal (1,500 searches per minute) is met many times over: realistic, varied queries
  top out around 600 requests/s (~14,000 searches per minute), about 500 requests/s even without
  any cache; one instance's process ceiling is ~1,000–1,100 requests/s.
- The dominant cost was embedding the query in the main process (CPU-bound). Moving it to worker
  threads, caching and coalescing search responses, caching norm pages and sizing the database
  pool raised the ceiling about 4.7×.
- Back-pressure does not raise capacity; it changes how the API fails past it: 600 simultaneous
  norm-page requests get clean 503s instead of 19-second queues.
- Past the ceiling the bottleneck is the kernel's TCP accept queue: connections time out before
  the application can reject them. Cutting at the connection level needs a reverse proxy (example
  configs in `deploy/`) or more instances. Measuring the true ceiling needs the generator on
  another machine.

## Evaluation harnesses

- **Ranking golden set** (`src/eval/golden.ts`, `src/eval/evaluar.ts`, `scripts/eval-ranking.ts`):
  queries with their expected norm; prints where each expected norm landed and the top-K
  precision. Runs against the internal channel `/api/admin/buscar/leyes`, so it never pollutes
  the usage log: `ADMIN_KEY=… npx tsx scripts/eval-ranking.ts`.
- **Fragment A/B** (`src/eval/fragmento.ts`, `scripts/ab-fragmento.sh`,
  `scripts/eval-fragmento.ts`): the share of top-K results whose fragment has the highlighted term,
  comparing the current branch with `origin/main`. Acceptance: no query gets worse (exit code 1
  otherwise). See [runbooks/ab-fragment.md](runbooks/ab-fragment.md).
- **Latency** is measured ad hoc with `scripts/medir-latencia.sh` against the internal channel, or
  with `EXPLAIN (ANALYZE, TIMING OFF)`.
