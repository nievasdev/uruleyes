# API protection

How the public API defends itself from abuse and overload without accounts: a client secret
as a deterrent, per-IP rate limits, in-flight caps, a response cache, CORS and a central error
handler. Implementation: `src/api/middleware.ts`, `src/api/server.ts`, `src/api/eventos.ts`.

Tests named below live in `src/__tests__/middleware.test.ts` unless another file is given.

## Requirements

- **R-87 — The client secret is a deterrent, off by default.** With `CLIENT_SECRET` set, every
  request needs a matching `X-Client-Secret` header (compared in constant time; a different
  length does not throw) or it gets 401 `{ "error": "No autorizado" }` with
  `Cache-Control: no-store`. Without it, nothing is checked, so the backend and the frontend can
  be deployed in any order. It is not authentication: the value ships in the frontend bundle.
- **R-88 — What skips the secret.** `/health`, `/api/admin/*` (it has its own key) and CORS
  preflight (`OPTIONS`) pass without it.
- **R-89 — The secret check runs first.** Before the rate limits and the cache, so a request
  without it never uses up quota or fills a cache.
- **R-90 — Per-IP rate limit on search.** At most 30 searches per minute per IP on
  `/api/buscar/*` (`MAX_BUSQUEDAS_POR_MINUTO`); over it, 429 with `Retry-After` in seconds. Each
  IP has its own window, which resets when it ends. The real IP comes from `CF-Connecting-IP`
  (set by Cloudflare), else from `X-Forwarded-For` through the first proxy (`trust proxy = 1`).
- **R-91 — Back-pressure instead of queues.** Searches (`MAX_INFLIGHT_BUSQUEDA`, default 150) and
  norm pages (`MAX_INFLIGHT_LEY`, default 200) have an in-flight cap; over it they answer 503
  with `Retry-After: 1` at once and release the slot when each request ends.
- **R-92 — Search responses are cached and coalesced.** Successful (200) search responses are
  kept 60 s in memory by full URL (`CACHE_BUSQUEDA_TTL_MS`, at most 1,000 entries, oldest
  dropped first). Identical concurrent requests share one computation. Responses say
  `X-Cache: MISS`, `COALESCED` or `HIT` and carry `Cache-Control: public, max-age=60,
  s-maxage=7200`; errors are never cached and go out with `no-store`.
- **R-93 — Order of the search pipeline.** Rate limit (cheapest, stops abuse first) → cache and
  coalescing (hits spend no quota) → in-flight cap → handler.
- **R-94 — Navigation events are rate-limited too.** `POST /api/eventos` allows 30 events per
  minute per IP; over it, 429 with `Retry-After`.
- **R-95 — CORS.** `CORS_ORIGIN` is a comma-separated list of allowed origins; unset, any origin
  is allowed.
- **R-96 — Errors never leak.** JSON bodies are limited to 10 KB. Any unhandled error (a
  database error, a malformed JSON body, a statement timeout) is logged on the server and
  answered with a generic 500 `{ "error": "Error interno" }`, never the stack. Every lookup
  that only decorates a response (the featured norm, the feedback boost, an alias promotion, a
  norm title) degrades to "without it" when it fails, and the search still answers 200.

## Acceptance criteria

- **CA-161** (R-87) — Given no secret configured (unset or empty), then everything passes.
  *Covered by:* `crearVerificadorSecretCliente › sin secret configurado (undefined)…`, `› sin secret configurado (string vacío)…`.
- **CA-162** (R-87) — Given a secret, then the right header passes; a wrong, missing or
  different-length header gets 401 without throwing; the 401 has `no-store` and
  `{ error: 'No autorizado' }`.
  *Covered by:* `› con secret: header correcto pasa`, `› … header incorrecto → 401`, `› … header ausente → 401`, `› … header de largo distinto → 401 sin excepción`, `› el 401 lleva Cache-Control: no-store…`.
- **CA-163** (R-88) — Given a secret, then `/health`, `/api/admin/*` and `OPTIONS` pass without it.
  *Covered by:* `› /health pasa sin header…`, `› /api/admin/* pasa sin header…`, `› OPTIONS pasa sin header…`.
- **CA-164** (R-87) — Given a secret configured in the app, then `GET /api/leyes` without it is
  401 and with it 200; `POST /api/eventos` without it is 401 and with it 204; `/health` is 200.
  *Covered by:* `api.int.test.ts › GET /api/leyes sin X-Client-Secret → 401`, `› … con X-Client-Secret correcto → 200`, `› POST /api/eventos sin X-Client-Secret → 401; con el header → 204`, `› GET /health responde 200 sin header (excepción)`.
- **CA-165** (R-91) — Given more requests in flight than the cap, then 503 with `Retry-After`,
  and the slot is released when a request ends.
  *Covered by:* `crearLimitador (back-pressure) › responde 503 + Retry-After…`.
- **CA-166** (R-90) — Given an IP over its limit, then 429 with `Retry-After`, another IP is not
  affected, and the quota resets after the window.
  *Covered by:* `crearRateLimitPorIp › bloquea con 429 + Retry-After…`, `› reinicia el cupo pasada la ventana`.
- **CA-167** (R-92) — Given identical concurrent searches, then one computation (`MISS` +
  `COALESCED`) and then `HIT`; non-200 responses are not cached.
  *Covered by:* `cacheBusquedaMw › coalescing…`, `› no cachea respuestas que no son 200`.
- **CA-168** (R-92) — Given a repeated search through the app, then `MISS` then `HIT`.
  *Covered by:* `api.int.test.ts › GET /api/buscar/articulos repetido → caché de búsqueda (MISS → HIT)`.
- **CA-169** (R-92) — Given more entries than the cache maximum, then the oldest is dropped
  (search cache and norm-page cache); given many IPs, then expired rate-limit entries are swept.
  *Covered by (branch `test/cobertura-api`):* `api.topes-cache.int.test.ts` (three cases).
- **CA-170** (R-90) — Given `CF-Connecting-IP`, then it identifies the user; without it, then
  `X-Forwarded-For` through the first proxy does.
  *Covered by:* `api.int.test.ts › log de búsquedas › el ip_hash distingue usuarios y es estable por IP (CF-Connecting-IP)`, `› sin CF-Connecting-IP, req.ip deriva de X-Forwarded-For (trust proxy)`.
- **CA-171** (R-90) — Given a direct client (not through Cloudflare), then it can set its own
  `CF-Connecting-IP`: the limit trusts the header by design.
  *Covered by:* `api.int.test.ts › log de búsquedas › documenta la confianza en los headers…`.
- **CA-172** (R-94) — Given the 31st event of the minute from one IP, then 429 with
  `Retry-After`.
  *Covered by:* `api.int.test.ts › POST /api/eventos › rate limit: la request 31 del minuto…`.
- **CA-173** (R-95) — Given `CORS_ORIGIN` with two origins, then only those get CORS headers;
  given it empty, then any origin is reflected.
  *Covered by:* `api.cors-rate-defaults.int.test.ts › CORS_ORIGIN seteada: un origen de la lista recibe…`, `› CORS_ORIGIN seteada: un origen FUERA de la lista no recibe el header…`; `CORS without an allow-list › reflects whatever origin the request comes from`.
- **CA-174** (R-96) — Given a malformed JSON body, then the central handler answers 500 without
  the stack.
  *Covered by (branch `test/cobertura-api`):* `api.degradacion.int.test.ts › server.ts: body JSON malformado en POST /api/feedback cae en el error handler global`.
- **CA-175** (R-96) — Given the featured-norm, feedback-boost, alias-promotion or norm-title
  query fails, then the search still answers 200 without that piece.
  *Covered by (branch `test/cobertura-api`):* `api.degradacion.int.test.ts` (the six `buscar/…` and `server-comun.ts` cases).
- **CA-176** (R-96) — Given the ruling list, ruling page, citations or case-law search query
  fails, then 500 with a generic message.
  *Covered by (branch `test/cobertura-api`):* `api.degradacion.int.test.ts` (the four `sentencias`/`leyes.ts` cases).
