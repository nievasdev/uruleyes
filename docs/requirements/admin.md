# Internal admin API

`/api/admin/*` — the internal panel: reading the search log and the navigation analytics,
moderating the curated levers ([ranking-levers.md](ranking-levers.md)) and editing the synonym
and alias dictionaries. Never public. Implementation: `src/api/admin.ts`, plus the internal
search channel mounted in `src/api/server.ts`.

Admin pagination: `page` (default 1) and `pageSize` (default 50, at most 200); non-numeric
values fall back to the defaults.

Tests named below live in `src/__tests__/api.int.test.ts` unless another file is given.

## Requirements

### Access

- **R-73 — Off unless configured.** Without `ADMIN_KEY` in the environment every admin endpoint
  answers 401 `{ "error": "No autorizado" }`, with no further detail.
- **R-74 — Constant-time key check.** The `X-Admin-Key` header is compared with
  `crypto.timingSafeEqual`; a missing or wrong key answers 401 (a different length too, without
  throwing). The admin API does not need the public client secret.
- **R-75 — Admin traffic is bounded, fresh and not logged.** Rate-limited per IP (60 requests
  per minute), never cached, and never written to the search log.

### Search log and analytics

- **R-76 — Raw search log.** `GET /api/admin/busquedas` lists log rows newest first, filterable
  by `texto` (contains, on the raw or the normalized query; `%` and `_` are escaped), `desde` /
  `hasta` (ISO or `YYYY-MM-DD`; anything else answers 400), `endpoint` (`leyes`, `articulos` or
  `sentencias`; anything else answers 400), `modo`, `sinResultados=1` (only zero-result rows)
  and an exact `ipHash`.
- **R-77 — Log aggregates.** `GET /api/admin/busquedas/agregados?desde=&hasta=` returns `total`,
  distinct users, zero-result searches, their percentage (one decimal, 0 when there are no rows),
  and the top 10 queries and top 10 zero-result queries by normalized key (identifier-only
  queries excluded), each with times and distinct users.
- **R-78 — Navigation aggregates.** `GET /api/admin/eventos/agregados?desde=&hasta=` returns
  totals, the most clicked norms (with title and median dwell; a norm without a match still
  appears with empty metadata), the top query → norm pairs, the dwell distribution and the
  queries without clicks.

### Moderation and dictionaries

- **R-79 — Feedback moderation.** `GET /api/admin/feedback?estado=` lists proposals by votes,
  then latest vote, with the norm's title and number and `busquedas` (how many times that
  normalized query was searched; 0 if never); an unknown `estado` answers 400.
  `POST /api/admin/feedback/:id/aprobar|rechazar` sets the status, idempotent and reversible;
  an unknown id answers 404.
- **R-80 — Suggestion moderation.** `GET /api/admin/sugerencias?estado=` lists suggestions by
  people, then age; an unknown `estado` answers 400. `PUT /api/admin/sugerencias/:q` writes one
  by hand (`origen = 'manual'`), normalizing the key; a new row is born pending unless `estado`
  says otherwise, and an existing one keeps its status. Approve and reject by id. Every change
  reloads the in-memory map at once. There is no delete: rejecting is the removal.
- **R-81 — Featured norm administration.** `GET`, `PUT` and `DELETE /api/admin/destacados/:q`.
  The key is normalized; a norm that does not exist or a query without conceptual text answers
  400; `activo = false` switches one off without losing it; deleting a missing one answers 404.
- **R-82 — Synonym dictionary.** `GET /api/admin/sinonimos` lists terms alphabetically.
  `PUT /api/admin/sinonimos/:termino { sinonimos: string[] }` takes a term of 2–60 characters
  and 1–10 synonyms of 2–60 characters different from the term (non-string entries are
  dropped; if none is valid, 400), and reloads the dictionary so searches use it without a
  restart. `DELETE` removes a term; 404 if it does not exist.
- **R-83 — Alias dictionary.** `GET`, `PUT` and `DELETE /api/admin/alias/:termino`. An alias
  points to a law number (an integer of an existing law; otherwise 400) or to a norm by
  `fuente_id`; switching between the two on the same term leaves only the new destination.
  Every change reloads the aliases so the next search uses them. Deleting a missing alias
  answers 404.

### Internal search channel

- **R-84 — Same search, not logged.** `/api/admin/buscar/leyes|articulos|sentencias` runs exactly
  the public search logic and returns the same envelope, with the same validation and
  pagination, but writes nothing to the search log and is not cached. It shares the public
  in-flight cap so tests can never overload the database.
- **R-85 — Tooling uses the internal channel.** The ranking evaluation and the fragment A/B
  harness query `/api/admin/buscar/*`, so measuring never pollutes the usage metrics.
- **R-86 — Admin validation errors are explicit.** Every 400 says which parameter is wrong and
  which values are accepted.

## Acceptance criteria

### Access

- **CA-137** (R-73) — Given no `ADMIN_KEY` in the environment, then every admin request is 401.
  *Covered by:* `admin: /api/admin/busquedas* › sin ADMIN_KEY seteada en el entorno → 401 siempre`.
- **CA-138** (R-74) — Given no `X-Admin-Key` or a wrong one, then 401, on every admin route.
  *Covered by:* `admin: /api/admin/busquedas* › …sin header X-Admin-Key → 401`, `› …con clave errónea → 401`; `búsqueda interna › sin X-Admin-Key → 401`, `› con X-Admin-Key inválida → 401`; `GET /api/admin/feedback sin X-Admin-Key → 401`; `admin: /api/admin/alias › …sin X-Admin-Key → 401`; `admin: /api/admin/eventos/agregados › sin X-Admin-Key → 401`; `api.destacados.int.test.ts › sin X-Admin-Key no se puede tocar nada`.
- **CA-139** (R-74) — Given a client secret is configured and the admin request has no
  `X-Client-Secret`, then the 401 comes from the admin check, not from the client secret.
  *Covered by:* `GET /api/admin/busquedas sin X-Client-Secret responde 401 de ADMIN…`.
- **CA-140** (R-75) — Given more than 60 admin requests in a minute from one IP, then 429.
  *No test yet* (the limiter itself is covered, see CA-166).

### Search log and analytics

- **CA-141** (R-76) — Given the right key, then rows come newest first.
  *Covered by:* `› con clave correcta → 200, orden ts DESC, id DESC`.
- **CA-142** (R-76) — Given `texto`, `desde`/`hasta`, `sinResultados=1` or `ipHash`, then only the
  matching rows.
  *Covered by:* `› filtro texto…`, `› filtro desde/hasta`, `› sinResultados=1…`, `› filtro ipHash exacto`.
- **CA-143** (R-76) — Given an invalid `endpoint` or `desde`, then 400.
  *Covered by:* `› endpoint inválido → 400`, `› desde inválido → 400`.
- **CA-144** (R-76) — Given `pageSize=2`, then `totalPages` is right; given non-numeric
  pagination, then the defaults apply.
  *Covered by:* `› paginación: pageSize=2 → totalPages correcto (default 50/tope 200)`; *non-numeric case by (branch `test/cobertura-api`):* `api.admin-bordes.int.test.ts › page/pageSize no numéricos → caen al default`.
- **CA-145** (R-77) — Given log rows, then totals, percentage, top queries and top zero-result
  queries; given no rows in range, then a 0 percentage; given an invalid `desde`, then 400.
  *Covered by:* `› GET /api/admin/busquedas/agregados: totales, pctSinResultados, topQueries y topSinResultados`, `› …sin filas en rango → pctSinResultados=0`, `› …con desde inválido → 400`.
- **CA-146** (R-78) — Given navigation events, then totals, top norms with median dwell, top
  query → norm pairs, the distribution and queries without clicks; given a pair with dwell
  events but no click, then its average position is null; given an invalid `desde`, then 400.
  *Covered by:* `admin: /api/admin/eventos/agregados › agregados: totales, topNormas, topQueryNorma (mediana)…`, `› desde inválido → 400`; `admin navigation aggregates › a query → norm pair that was read but never clicked › has no average click position, and still reports its dwell`.
- **CA-147** (R-76, R-77, R-78) — Given no filters at all, then all three endpoints answer 200;
  given a clicked norm with no matching row, then it appears with empty metadata.
  *Covered by (branch `test/cobertura-api`):* `api.admin-bordes.int.test.ts › ramas de WHERE vacío…` (four cases).

### Moderation and dictionaries

- **CA-148** (R-79) — Given `estado=pendiente`, then the pending proposal; given an unknown
  status, then 400; given `pageSize=999`, then 200 per page.
  *Covered by:* `› GET /api/admin/feedback?estado=pendiente…`, `GET /api/admin/feedback — bordes › ?estado=cualquiera → 400`, `› ?pageSize=999 se clampea al tope 200…`.
- **CA-149** (R-79) — Given proposals, then they are ordered by votes and latest vote, and
  `busquedas` counts the log rows with that key (0 if never searched).
  *Covered by:* `› orden votos DESC, ultima_vez DESC`, `› el campo busquedas cuenta las filas de busquedas_log…`.
- **CA-150** (R-79) — Given an unknown id to approve or reject, then 404.
  *Covered by:* `› aprobar/rechazar id inexistente → 404`.
- **CA-151** (R-80) — Given no `estado`, `estado=pendiente` or `estado=xxx`, then all, the
  pending ones, or 400.
  *Covered by (branch `test/cobertura-api`):* `api.admin-bordes.int.test.ts › GET /api/admin/sugerencias (listado paginado)` (three cases).
- **CA-152** (R-80) — Given a suggestion approved or written through the API, then it is live
  without a restart; given an identifier-only key, then 400.
  *Covered by:* see CA-106, CA-118, CA-119.
- **CA-153** (R-81) — Given a `PUT`, then the featured norm is created, normalized and visible;
  given a missing norm or a query without concepts, then 400; given `activo = false`, then it is
  switched off; `GET` lists it with the norm's title; `DELETE` removes it and a second `DELETE`
  is 404.
  *Covered by:* `api.destacados.int.test.ts › PUT crea el destacado…`, `› PUT rechaza una norma inexistente y una query sin texto conceptual`, `› PUT con activo=false apaga uno existente`, `› GET lista con el título de la norma; DELETE lo borra y después da 404`.
- **CA-154** (R-82) — Given `GET`, then terms in order; given a `PUT`, then searches use the new
  synonym without a restart; given a 1-character term, no array, 11 synonyms or only synonyms
  equal to the term, then 400; non-string entries are dropped; `DELETE` twice gives 200 then
  404.
  *Covered by (branch `test/cobertura-api`):* `api.admin-bordes.int.test.ts › CRUD de sinónimos` (nine cases).
- **CA-155** (R-83) — Given a `PUT` to an existing law, then 200 and listed; to a missing law or a
  non-integer number, then 400; `DELETE` removes it and then 404.
  *Covered by:* `admin: /api/admin/alias…` (four cases).
- **CA-156** (R-83) — Given the destination switched from law number to `fuente_id` and back,
  then only the new one remains, searches use it, and `GET` returns `fuente_id`.
  *Covered by:* `admin: /api/admin/alias — cambiar de destino…` (four cases).

### Internal search channel

- **CA-157** (R-84) — Given the same query on `/api/admin/buscar/leyes` and `/api/buscar/leyes`,
  then the same envelope; all three internal endpoints answer 200.
  *Covered by:* `búsqueda interna › paridad…`, `› los 3 endpoints (leyes/articulos/sentencias) responden 200…`.
- **CA-158** (R-84) — Given a search through the internal channel, then no log row.
  *Covered by:* `búsqueda interna › no contamina busquedas_log…`.
- **CA-159** (R-84) — Given an empty `q`, then 400; given `page`/`pageSize`, then they apply.
  *Covered by:* `búsqueda interna › q vacía/ausente por el canal admin → 400…`, `› pageSize/page respetados por el canal admin…`.
- **CA-160** (R-85) — Given the evaluation harness, then it ranks the golden set through a
  search function and reports positions and top-K precision.
  *Covered by:* `eval.test.ts`, `eval-fragmento.test.ts`.
