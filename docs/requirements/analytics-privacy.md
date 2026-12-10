# Analytics and privacy

What the backend records about use, and how it keeps that anonymous: the search log, the
post-search navigation beacon, and the hashing of IPs. There are no user accounts. The records
feed the admin panel ([admin.md](admin.md)) and the suggestion mining
([ranking-levers.md](ranking-levers.md)). Implementation: `src/api/server-comun.ts`
(`registrarBusqueda`, `hashIp`), `src/api/eventos.ts`.

Tests named below live in `src/__tests__/api.int.test.ts` unless another file is given.

## Requirements

- **R-97 — Raw IPs are never stored.** Every record keeps `ip_hash = sha256(ip + FEEDBACK_SALT)`
  instead of the IP. The IP is the one described in R-90. The salt is private and required: the
  API does not start without it or with it empty, and there is no default in the code. The
  hashes stored while production ran without a salt are rehashed once as
  `sha256(old hash + FEEDBACK_SALT)` ([runbook](../technical/runbooks/rehash-ip-hashes.md)).
- **R-98 — Every public search is logged, after answering.** Each `/api/buscar/*` request writes
  one `busquedas_log` row (hashed IP, raw query up to 500 characters, normalized key, endpoint,
  mode, honest match count) after the response is sent, without waiting for it: a slow or
  failed insert only logs a warning and never affects the response. The internal channel and
  the admin API are not logged.
- **R-99 — Navigation beacon.** `POST /api/eventos` records what happens after a search: `click`
  on a result (optionally the article and its position, 1–200), `dwell` (time on a result, an
  integer ≥ 0 capped at 30 minutes instead of rejected) and `informe` (a norm copied into the
  lawyer's report; one event per norm, the query may be empty). It answers 204 and stores the
  row in the background, with the normalized key computed on the server.
- **R-100 — The beacon is strictly validated.** Every field is checked before accepting: the
  type, the endpoint (`leyes`/`articulos` for clicks and dwells, `informe` only for reports),
  the query (required and at most 500 characters except in reports), `fuenteId` (lower case,
  digits and dashes, at most 100), and fields that do not apply to the type are rejected.
  Invalid payloads (including non-objects) answer 400 and store nothing. Identifier-only
  queries are valid here, unlike feedback. Norm existence is not checked (it is a high-volume
  log; orphans simply do not match in the panel).
- **R-101 — Analytics are aggregated only in the admin API.** Nothing public exposes the log or
  the events.
- **R-102 — Searches made for testing are not usage.** Maintainers and tools query through the
  internal admin channel, which is not logged, so usage metrics only count real users.

## Acceptance criteria

- **CA-177** (R-98) — Given a search, then one `busquedas_log` row is written without delaying
  the response.
  *Covered by:* `log de búsquedas (busquedas_log) › una búsqueda registra una fila en busquedas_log (fire-and-forget)`.
- **CA-178** (R-98) — Given a case-law search, then the row has `endpoint = 'sentencias'`.
  *Covered by:* `sentencias-api.int.test.ts › log de búsquedas… › una búsqueda de sentencias registra una fila con endpoint='sentencias'`.
- **CA-179** (R-97) — Given two IPs, then two different hashes; the same IP always gives the
  same one.
  *Covered by:* `› el ip_hash distingue usuarios y es estable por IP (CF-Connecting-IP)`.
- **CA-180** (R-98) — Given a truncated full-text window, then the log stores the honest count.
  *Covered by:* `api.perillas.int.test.ts › registra en busquedas_log.total el totalCoincidencias honesto…`.
- **CA-181** (R-98, R-102) — Given a search through `/api/admin/buscar/*`, then no row.
  *Covered by:* `búsqueda interna › no contamina busquedas_log…`.
- **CA-182** (R-99) — Given a valid click, then 204 and a row with the server's normalized key;
  given a dwell of 45 minutes, then it is stored as 30.
  *Covered by:* `POST /api/eventos › click válido → 204…`, `› dwell válido → 204 y fila con dwell_ms; 45 min queda capeado a 30`.
- **CA-183** (R-100) — Given an invalid payload, then 400 and nothing stored.
  *Covered by:* `POST /api/eventos › payload inválido → 400 y no inserta`.
- **CA-184** (R-99, R-100) — Given a minimal or complete click, a dwell, an identifier-only
  query, or a report with or without a question, then it is accepted, with `q` and `fuenteId`
  trimmed.
  *Covered by:* `eventos.test.ts › validarEvento › acepta un click mínimo…`, `› acepta un click completo…`, `› acepta un dwell válido`, `› acepta query identificador-only…`, `› trimea q y fuenteId`, `› acepta un informe con q vacía…`, `› acepta un informe con pregunta escrita`.
- **CA-185** (R-100) — Given an invalid type, endpoint, query, `fuenteId`, article, position or
  dwell, a field that does not apply to the type, a report through a search endpoint or a click
  through `informe`, or a non-object body, then it is rejected without throwing.
  *Covered by:* `eventos.test.ts › validarEvento` (the fifteen `rechaza …`, `exige …` and `capea …` cases).
- **CA-186** (R-97) — Given `FEEDBACK_SALT` missing or empty, then the API does not start and
  says which variable to set; given it set, then the API starts. Given unsalted hashes, then the
  rehash salts every one in every table, all or none, and refuses a second run or a missing salt.
  *Covered by:* `feedback-salt.test.ts › requireFeedbackSalt`, `api.main.int.test.ts › main.ts (entry point)`, `ip-hash-rehash.int.test.ts › rehashIpHashes`.
