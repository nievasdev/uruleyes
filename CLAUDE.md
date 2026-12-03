# CLAUDE.md

Guidance for Claude Code (and any contributor) working in this repository. It says **how we
work**; what the system does is in `docs/requirements/`, how it is built in `docs/technical/`.

## What this repository is

The backend of Uruleyes, a search engine over Uruguayan legislation and case law for lawyers:
scrapers, a normalization and enrichment pipeline, and a read-only Express API. One TypeScript
project. The web app (`uruleyes-frontend`) and the admin panel (`uruleyes-panel`) are separate
repositories that only talk to this one over HTTP. Start with
[`docs/technical/architecture.md`](docs/technical/architecture.md).

```bash
npm install && git config core.hooksPath .githooks
./test-all.sh            # typecheck + lint + knip + unit
./test-all.sh --int      # + integration (ephemeral PostgreSQL)
./test-all.sh --cobertura   # combined unit + integration coverage with per-folder floors (pre-push)
MUTATE=<files> npm run mutation       # Stryker against unit tests (goal: 100%)
MUTATE=<files> npm run mutation:int   # Stryker against integration tests
npx tsx src/ingesta/index.ts --diario   # ingestion CLI; every flag in docs/technical/ingestion.md
npx tsx src/api/main.ts                 # the API on PORT (default 4000)
```

## Workflow

This workflow is mandatory.

### Communication

- With the maintainer, write in **Spanish**; explain acronyms the first time, with an example.
- File changes are made with the Edit/Write tools, never with shell commands (`sed`, heredocs,
  `cat >`), so every change is visible. Subagents never edit files.
- Before implementing anything non-trivial, discuss the approach and wait for an OK; then present
  a concrete coding plan (files, what changes, which tests) and wait for an OK again.

### Before coding: requirements

1. Update the living requirements (`docs/requirements/`, one file per area): `R-xx` (what the
   system does) and `CA-xx` (Given / When / Then, naming the R they verify and the test that
   covers them). IDs are unique and never reused or renumbered.
2. Only then code, with TDD.

The technical documentation (`docs/technical/`) is updated **in the same commit** as the code it
describes.

### TDD, one commit per cycle

Red, green and refactor are phases of **one cycle** and go in **one commit**, made when the cycle
closes (after mutation).

- **Plan** — before each cycle, say which CA it covers, which test will be written and which files
  change; wait for the OK.
- **Red** — the failing test. If the code does not exist yet, create a stub so the test fails on
  the assertion, not on the import.
- **Green** — the minimum to pass.
- **Refactor** — invoke the `clean-code-ts` skill (local, see below) on the cycle's diff, code and
  tests, and go through the whole "Clean code" checklist below. Repeat until nothing is left, and
  show what was flagged, what was applied and what was discarded, and why. Then `npm run knip`
  must pass: whatever the cycle left unused is deleted before mutation.
- **Mutation** — Stryker on the cycle's files: the files it changed **and** the files affected by
  it (for example, callers of a function that changed), always whole, old code included.
  `npm run mutation` for code covered by unit tests, `npm run mutation:int` for code only
  integration tests reach. The goal is **100%**: no surviving mutant is accepted. If one looks
  equivalent, rewrite the code without changing behavior, or raise it with the maintainer; never
  accept it on your own.
- **Commit** — Conventional Commits in English (`feat|fix|test|refactor(scope): …`) with the R/CA
  covered. `test:` is only for tests that pass from the start because they cover existing behavior
  (characterization, or killing a mutant); a cycle that changes behavior is `feat` or `fix`.
  `./test-all.sh` must pass before committing (the hook runs it).

After each phase, stop, show what was done and wait for the OK. Exception: when the maintainer
says "hacelo completo", do every phase without stopping and summarize at the end, collecting the
production or design decisions that came up for that summary.

If a characterization test shows that production code has to change, stop and ask: it may be a
bug, and changing it is a decision. Do not move to the next task with open issues, including bugs
found on the way.

### Refactoring existing code

The code written before this workflow does not comply yet. Each refactor cycle takes one file (or
one slice): characterization tests first (from the CAs marked "no test yet" in
`docs/requirements/`), then English names, the design pattern below and the clean code checklist,
then 100% mutation. The file then leaves `LEGACY_FILES` in `eslint.config.js` and, if listed,
the pending-decision list in `knip.jsonc`. **Both lists only shrink; never add to them.** Deleting
something from the knip list needs the maintainer's OK.

## Clean code

Everything new, code and tests, must comply:

- **SOID** (SOLID without the L: we do not use inheritance, so Liskov does not apply):
  - **S** — single responsibility: each function or module has one reason to change.
  - **O** — open/closed: a new case is added without modifying what already works (a new source
    or a new ranking lever is registered, not an `if` added to a dispatcher).
  - **I** — interface segregation: small parameter objects and types; nobody receives what it
    does not use.
  - **D** — dependency inversion: logic receives its dependencies (query function, fetch, clock,
    model) instead of importing them, so it is tested without module mocks.
- **GRASP**: *information expert* (the module that has the data does the work), *creator*, *low
  coupling*, *high cohesion*, *controller* (handlers only coordinate), *pure fabrication*
  (adapters exist to keep cores pure), *indirection* and *protected variations* (each external
  source and service behind its own adapter).
- **KISS**: the simplest solution that solves the case.
- **DRY**: a business rule lives in one place. Not "never repeat two lines": if joining two similar
  things couples them, keep them apart.
- **YAGNI**: no parameters, options or abstractions "just in case"; only what an R or CA asks for.
- **POLA** (least surprise): a function does what its name says and nothing else.
- **Names**: functions are verbs, types are nouns; they say the intent, no abbreviations.
- **Functions** small and at one level of abstraction.
- **Parameters**: more than 2 → one named object (`{ query, filters }`).
- **Compute or change state**, not both.
- **No magic numbers**: thresholds, limits, times and weights are named constants.
- **Errors** with their own type (`SourceRejectedError`), not a generic `throw new Error("…")`.
- **Comments** only for the *why* the code does not say.
- **Tests** readable as a specification: one behavior per test, Arrange / Act / Assert, grouped by
  question in `describe`, names that tell the behavior, named constants and helpers.
- **FIRST tests**:
  - **F**ast: no real waits; time is faked with `vi.useFakeTimers()` and advanced.
  - **I**ndependent: each test prepares its own data and leaves nothing for the next. Check with
    `npx vitest run <file> --sequence.shuffle --sequence.seed=<n>` for several seeds.
  - **R**epeatable: same result at any time and in CI; pin the clock if they depend on the date.
  - **S**elf-validating: pass or fail by their assertions, with no stray errors in the output.
  - **T**imely: written before the code, in the red phase.

ESLint enforces part of it (`npm run lint`, no warnings allowed): complexity 5, nesting depth 2,
2 parameters, 20 lines per function (not in tests), no magic numbers, no `console.log` outside
`src/ingesta/`. knip enforces no dead code. The refactor phase of each cycle checks the rest.

### The clean code skill

`.claude/skills/clean-code-ts/` is a **local** skill (gitignored: its origin and license are
unknown, so it is not published). Each maintainer keeps a copy. Without it, apply the checklist
above by hand.

## Design pattern: vertical slices with ports and adapters

Each area — searching norms, articles or case law; each ingestion source; each curated lever — is
a slice: what changes together lives together.

- **Core** (`*-core.ts` and similar): pure functions. No `db.ts`, no Express, no `fetch`, no clock,
  no environment. They receive data and dependencies as parameters and return data. Unit-tested.
- **Adapters**: Express handlers, SQL queries, HTTP clients for the sources, the embedding model,
  SMTP. Thin: gather the data, call the core, write the answer. Integration-tested.
- **Dependencies point inwards.** A core never imports an adapter. `pureza-unit.test.ts` enforces
  it for the unit suite (no unit test may reach `db.ts`).
- **Configuration is read once, at the edge** (`intEnv`/`floatEnv` in the adapter), and passed in.
- A new source, ranking lever or endpoint is a new slice that follows the same split — not a new
  branch inside an existing function.

Existing exceptions are listed in `LEGACY_FILES`; they are fixed only as part of their refactor
cycle, never extended.

## Code rules

- **Language**: identifiers, comments, commit messages and docs in **English**. Anything an end
  user reads stays in **Spanish** (API error messages, labels, topic names). The HTTP contract and
  the database schema are still in Spanish; they are renamed together with the frontend at the end
  of the refactor, not file by file.
- Tests never call external services (Parliament, IMPO, BJN, Gemini, Ollama, SMTP): mock or fake
  them.
- **Querying the production API** (searches, admin): always over SSH against localhost on the
  server (`tailscale ssh "$URULEYES_SSH" "curl -s http://127.0.0.1:4000/api/…"`), never through
  the public domain, so testing does not pollute the CDN analytics. Prefer the internal channel
  `/api/admin/buscar/*`, which is not logged either.
- **One branch.** The refactor lives on a single branch; no parallel branches or worktrees. Work
  found elsewhere is merged into it and the other branch deleted.
- **Never push.** The maintainer pushes (the SSH key has a passphrase and is not loaded on
  purpose). Hand over the exact `git push` command. Read-only fetches are fine.
- `git add` concrete paths and review what is staged before committing.
- npm (`package-lock.json`).

## Where things are

- Requirements: `docs/requirements/README.md`.
- Architecture, data model, search, ingestion, testing, deployment, runbooks: `docs/technical/`.
- Contributing and commit format: `CONTRIBUTING.md`. Security: `SECURITY.md`.
