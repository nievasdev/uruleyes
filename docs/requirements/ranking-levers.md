# Curated ranking levers

Three levers let people improve results without changing the search code. Each one is
**moderated**: nothing reaches users until a maintainer approves it in the admin panel, and
none of them ever applies to a query that asks for a norm by its identifier (principle 3).

| Lever | What it does | Who proposes |
|---|---|---|
| Relevance feedback | Multiplies a norm's score (at most × 1.5) | Users vote, an admin approves |
| Featured norm | Pins one norm above the results ("Norma más relevante") | An admin |
| Reformulation suggestion | Offers "probá con: …" next to the results | Mined from the log, a local model, or an admin |

Implementation: `src/api/feedback.ts`, `src/api/server-comun.ts` (`buscarFactoresAprobados`),
`src/comun/destacados-db.ts`, `src/comun/sugerencias-db.ts`, `src/ingesta/sugerencias*.ts`,
`src/api/buscar/ranking.ts` (`factorBoost`). Moderation endpoints are in [admin.md](admin.md).

Tests named below live in `src/__tests__/api.int.test.ts` unless another file is given.

## Requirements

### Relevance feedback

- **R-47 — Anyone can propose the right norm for a query.** `POST /api/feedback { q, fuenteId,
  articuloId? }` creates or grows a **pending** proposal and answers 201 with the vote count.
  A vote never boosts by itself, and the response never reveals the moderation status.
- **R-48 — Votes are validated.** `q` must be non-empty, at most 500 characters and have
  conceptual text (identifier-only queries answer 400); `fuenteId` must exist (404 if not);
  `articuloId`, when given, must be a positive integer that belongs to that norm (400 if not).
- **R-49 — One vote per person.** The same hashed IP voting the same query and norm again gets
  200 `yaVotado: true` and does not add a vote. A vote with an article and one without are
  different proposals. A second vote from the same IP within 90 seconds, for anything, answers
  429 with `Retry-After`.
- **R-50 — Moderation does not reset the count.** Votes keep adding to an approved or rejected
  proposal without changing its status.
- **R-51 — Only approved proposals boost.** In conceptual searches, a norm with an approved
  proposal for the same normalized query has its score multiplied by
  `1 + min(0.5, ln(1 + votes) × 0.35)`: one vote ≈ × 1.24, capped at × 1.5 (four votes or
  more). Rejecting it, or never approving it, leaves the order unchanged; approving and
  rejecting are reversible on the next request.
- **R-52 — Paraphrases share the boost.** Without an exact key match, a proposal whose query
  embedding has cosine ≥ 0.92 with the search's applies too. Both sides embed the
  **normalized key**, never the raw text.
- **R-53 — The boost never inserts and never applies to filters.** It only reorders norms the
  search already found, and never in `modo: "filtros"`.

### Featured norm

- **R-54 — A featured norm is shown apart.** `/api/buscar/leyes` returns it in `destacado`,
  shaped like a hit plus `nota` and `via`, with no fragment, and removes it from `data` so it is
  not shown twice. `total` and `conteos` still count it. Without one, `destacado` is `null`.
- **R-55 — It triggers on paraphrases.** Exact normalized key first, then cosine ≥ 0.92 on the
  normalized key (`BUSCAR_UMBRAL_SIM_DESTACADO`). A distant query does not trigger it.
- **R-56 — It respects the request.** Never for a query with an identifier, never a norm of a
  different `tipo` than the open tab, never when it is switched off (`activo = false`).

### Reformulation suggestions

- **R-57 — Only approved suggestions reach users.** All three search endpoints return
  `sugerencia` (or `null`) from approved rows only, looked up in memory. Pending and rejected
  rows never reach users. Approving through the admin API publishes it without a restart.
- **R-58 — Never on identifiers.** A query with a law, article or decree number gets no
  suggestion, even if an approved row matches its normalized key. Lookup is by normalized key,
  so word order does not matter.
- **R-59 — Real reformulations are mined first.** `--sugerencias` rebuilds sessions from the
  log per hashed IP (30-minute inactivity gap; the same query sent to several tabs counts once;
  `A → B → A` stays three steps) and keeps sessions whose first query has no anchor and a later
  one does (a click or ≥ 15 s on a result). The destination is the last anchored step that is
  still on the same topic (conceptual overlap measured on the shorter side). Pairs count
  distinct people; with two destinations the most voted wins, and an exact tie is dropped.
- **R-60 — A local model only fills the gaps.** `--sugerencias-llm` asks a local Ollama model
  for rewrites of failed queries that nobody reformulated, with the real pairs as examples.
  A candidate is dropped if it contains any digit (an invented law number is the risk principle
  3 forbids), is empty, longer than 120 characters, a paragraph, has no conceptual text,
  normalizes to the query itself, or finds nothing in the corpus. Candidates are tried in order
  and the first valid one is kept. A model failure skips that query. By default queries that
  had results but no anchor are ignored (noisy signal).
- **R-61 — Everything is born pending, and rejections are tombstones.** Mined and model rows are
  `pendiente`. Re-mining never revives a rejected row nor overwrites an approved one; a pending
  row is updated with the new evidence. Nothing deletes rows.
- **R-62 — A suggestion must be reachable and useful.** A suggestion written by hand is stored
  under the normalized key; a query that is only an identifier, or a suggestion that normalizes
  to the same key as the query, is rejected.

## Acceptance criteria

### Relevance feedback

- **CA-91** (R-47) — Given a first vote, then 201, `votos: 1`, a pending proposal, and the order
  of `/api/buscar/leyes` unchanged.
  *Covered by:* `POST /api/feedback (moderado)… › voto feliz…`, `› propuesta pendiente NO reordena /api/buscar/leyes…`.
- **CA-92** (R-48) — Given an empty `q`, a 501-character `q` or an identifier-only `q`, then 400;
  given an unknown `fuenteId`, then 404; given an `articuloId` of another norm, then 400.
  *Covered by:* `› validaciones: q vacío → 400`, `› q = 'x'.repeat(501) → 400…`, `› validaciones: q solo identificador… → 400`, `› validaciones: fuenteId inexistente → 404`, `› validaciones: articuloId que pertenece a OTRA norma → 400`.
- **CA-93** (R-49) — Given the same IP, query and norm voted before, then 200 `yaVotado` and no
  new vote; given a second vote right away from the same IP, then 429.
  *Covered by:* `› dedup por IP… → 200 yaVotado, no suma`, `› rate limit: segundo voto inmediato… → 429`.
- **CA-94** (R-49) — Given a vote with a valid article, then 201 and the admin list shows it;
  without the article, then it is a different proposal; repeating the article vote, then
  `yaVotado`.
  *Covered by:* `› voto con articuloId VÁLIDO…`, `› misma IP+q+norma SIN articuloId → propuesta DISTINTA…`, `› repetir el voto granular exacto… → 200 yaVotado`.
- **CA-95** (R-49) — Given the cooldown, then the first try passes, a second within the window is
  blocked with the remaining wait (and does not restart the window), it passes again once the
  window has passed, each key is independent, and expired keys are swept from memory without
  touching the ones still cooling down.
  *Covered by:* `cooldown-limiter.test.ts › createCooldownLimiter` (ten cases).
- **CA-96** (R-50) — Given votes on an approved proposal, then `votos` grows and the status stays.
  *Covered by:* `› votos sobre una propuesta APROBADA aumentan votos sin tocar estado`.
- **CA-97** (R-51) — Given an approved proposal, then that norm overtakes the one above it;
  given it is rejected, then the base order returns; given it is approved again, then it boosts
  again.
  *Covered by:* `› aprobar reordena /api/buscar/leyes…`, `› rechazar deja de boostear…`, `› revertir: aprobar de nuevo…`.
- **CA-98** (R-51) — Given 0, 1, 3, 4 and 100 votes, then factors 1, ≈ 1.2426, ≈ 1.485, 1.5 and
  1.5, never decreasing.
  *Covered by:* `ranking.test.ts › factorBoost` (six cases).
- **CA-99** (R-51, R-53) — Given a promoted id, then it overtakes a better-ranked one, within the
  cap; a factor ≤ 1 promotes nothing; it combines with the repeal penalty.
  *Covered by:* `ranking.test.ts › fusionarRRF — promovidos` (first four cases).
- **CA-100** (R-52) — Given a paraphrase with another key, then it triggers the boost; given a
  distant proposal, then it does not; the normalized key is what gets embedded.
  *Covered by:* `api.feedback-semantico.int.test.ts` (four cases).

### Featured norm

- **CA-101** (R-54) — Given no featured norm, then `destacado` is `null`.
  *Covered by:* `api.destacados.int.test.ts › sin ningún destacado cargado el campo viaja null`.
- **CA-102** (R-54) — Given an active one, then it comes in `destacado` shaped like a hit and is
  not repeated in `data`.
  *Covered by:* `› un destacado activo sale en el envelope con la forma de un hit`, `› la norma destacada NO se repite dentro de data`.
- **CA-103** (R-55) — Given a paraphrase, then it triggers; given a distant query, then it does
  not; the normalized key is embedded.
  *Covered by:* `› una PARÁFRASIS dispara…`, `› un destacado lejano NO dispara…`, `› la vía semántica embebe la CLAVE NORMALIZADA…`.
- **CA-104** (R-56) — Given `activo = false`, a query with a law number, or a featured norm of
  another `tipo`, then nothing is featured.
  *Covered by:* `› activo=false lo apaga sin perder la fila`, `› NUNCA destaca sobre una query con número de ley`, `› no destaca una norma de otro tipo que el de la pestaña abierta`.

### Suggestions

- **CA-105** (R-57) — Given an approved suggestion, then it travels in `/leyes`, `/articulos`
  and `/sentencias`; pending or rejected ones never do; no suggestion is `null`.
  *Covered by:* `api.sugerencias.int.test.ts › una sugerencia APROBADA aparece…`, `› la misma sugerencia viaja en /articulos y /sentencias`, `› una sugerencia PENDIENTE no llega…`, `› …RECHAZADA tampoco llega…`, `› una query sin sugerencia cargada devuelve null…`.
- **CA-106** (R-57) — Given a suggestion approved through the admin API, then it is live without
  a restart.
  *Covered by:* `› aprobar por el endpoint admin la pone en vivo SIN reiniciar el server`.
- **CA-107** (R-58) — Given a query with a law or article number, then no suggestion; given the
  words in another order, then the same suggestion.
  *Covered by:* `› NUNCA sugiere sobre una query con número de ley…`, `› NUNCA sugiere sobre una query con número de artículo`, `› la sugerencia es insensible al orden…`.
- **CA-108** (R-59) — Given log rows out of order, then sessions are split per IP and ordered;
  the same query on several tabs is one step; `A → B → A` is three steps; a gap longer than
  the window opens a new session.
  *Covered by:* `sugerencias-core.test.ts › sesionizar` (five cases).
- **CA-109** (R-59) — Given a session whose first query failed and a later one anchored, then a
  pair; if the first anchored, none anchored, or there is one search, then no pair; the last
  anchored step is the destination; identifier-only queries are ignored.
  *Covered by:* `sugerencias-core.test.ts › extraerPares` (six cases).
- **CA-110** (R-59) — Given a topic jump, then it is not a pair; a contained query overlaps 1;
  overlap uses the shorter side.
  *Covered by:* `sugerencias-core.test.ts › solapeConceptual y el filtro de tema` (seven cases).
- **CA-111** (R-59) — Given repeated pairs, then distinct people are counted; two destinations
  → the most voted; a tie → dropped.
  *Covered by:* `sugerencias-core.test.ts › agruparPares` (three cases).
- **CA-112** (R-60) — Given failed queries, then they are collected with their zero-result
  count, excluding those with a real pair and those that anchored.
  *Covered by:* `sugerencias-core.test.ts › extraerFallidas` (three cases).
- **CA-113** (R-60) — Given a candidate with digits, empty, a paragraph, without conceptual text
  or normalizing to the query, then it is rejected.
  *Covered by:* `sugerencias-core.test.ts › validarCandidata` (six cases).
- **CA-114** (R-60, R-61) — Given a valid rewrite, then it is proposed pending with origin
  `llm`; with an invented law number or no corpus match, then it is dropped.
  *Covered by:* `sugerencias-llm.test.ts › propone la reescritura válida…`, `› descarta la reescritura con un número de ley alucinado`, `› descarta la reescritura que no machea nada en el corpus`.
- **CA-115** (R-60) — Given several candidates, then the first valid one is kept; no answer
  counts as no proposal; a model failure skips the query; `--dry-run` writes nothing; the
  per-run limit is respected.
  *Covered by:* `sugerencias-llm.test.ts › prueba las candidatas en orden…`, `› cuenta como sin_propuesta…`, `› un fallo de Ollama no rompe la corrida…`, `› en dry-run no escribe nada…`, `› respeta el límite…`.
- **CA-116** (R-60) — Given queries that had results but no anchor, then they are ignored by
  default and processed with `incluirSinAncla`.
  *Covered by:* `sugerencias-llm.test.ts › por default IGNORA…`, `› con incluirSinAncla las procesa igual`.
- **CA-117** (R-61) — Given re-mining, then a rejected row stays rejected with its text, an
  approved one is not overwritten, a pending one is updated.
  *Covered by:* `api.sugerencias.int.test.ts › proponerSugerencia respeta las decisiones humanas (la lápida)` (three cases).
- **CA-118** (R-62) — Given a suggestion written by hand with a normal phrase, then it is
  published and offered.
  *Covered by:* `api.sugerencias.int.test.ts › una sugerencia cargada a mano por PUT…`, `› una sugerencia escrita a mano por PUT queda publicada y se ofrece`.
- **CA-119** (R-62) — Given a hand-written row whose query is only an identifier, then 400.
  *Covered by:* `› el PUT rechaza una consulta que es solo un identificador`.
- **CA-120** (R-62) — Given a suggestion that normalizes like the query, then it is not offered.
  *Covered by:* `› no sugiere una reformulación que normaliza igual que la query buscada`.
