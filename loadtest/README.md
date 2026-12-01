# loadtest/ — Pruebas de carga del API

Scripts en Node puro (sin dependencias). Ver las conclusiones en
[`../docs/technical/testing.md`](../docs/technical/testing.md#load-testing).

```bash
# 1) Levantar una instancia aislada para no tocar la de dev
PORT=4100 npx tsx src/server.ts &

# 2a) Escenario objetivo: 1500 usuarios en 60 s (1 búsqueda + 1-2 leyes c/u)
USUARIOS=1500 DURACION_S=60 BASE_URL=http://localhost:4100 node loadtest/carga.mjs

# 2b) Barrido de techo (closed-loop) para ver dónde satura
for C in 20 50 100 200; do
  CONCURRENCIA=$C DURACION_S=12 BASE_URL=http://localhost:4100 node loadtest/estres.mjs
done
```

- `carga.mjs` — modelo de llegada abierto (realista). Variables: `USUARIOS`, `DURACION_S`,
  `THINK_MIN_MS`/`THINK_MAX_MS`, `PAGE_SIZE`, `TIMEOUT_MS`, `BASE_URL`.
- `estres.mjs` — bucle cerrado para encontrar el techo. Variables: `CONCURRENCIA`,
  `DURACION_S`, `BASE_URL`, `DISTINCT`/`ZIPF` (variedad de queries).
- `carga-frontend.mjs` — **reproduce el flujo real de la SPA `../app`**: `/api/buscar/leyes`
  (default) o `/api/buscar/articulos` (pestaña, `PCT_ARTICULOS`), `pageSize=20`, + detalle de
  ley. Variables: `USUARIOS`, `DURACION_S`, `PCT_ARTICULOS`, `ZIPF`, `BASE_URL`.

  ```bash
  USUARIOS=1500 DURACION_S=60 BASE_URL=http://localhost:4100 node loadtest/carga-frontend.mjs
  ```
- `resultados/` — JSON crudo de cada corrida.

## Umbrales de pase/fallo (gate de CI)

`carga.mjs` y `carga-frontend.mjs` (los escenarios **realistas**) evalúan la corrida contra
umbrales y **salen con código ≠ 0 si no se cumplen** — así sirven como gate en CI nocturno.
`estres.mjs`/`techo-frontend.mjs` son barridos exploratorios (buscan el techo): no gatean.

Umbrales por defecto (todos override por env, ver `umbrales.mjs`):

| Env | Default | Qué controla |
|---|---|---|
| `UMBRAL_ERR_RATE` | `1.0` | % máximo de error por etapa (5xx/timeouts) |
| `UMBRAL_P95_BUSQUEDA_MS` | `1500` | p95 máximo de las búsquedas |
| `UMBRAL_P95_LEY_MS` | `500` | p95 máximo del detalle de ley |
| `UMBRAL_THROUGHPUT_PCT` | `95` | % del caudal ofrecido (`USUARIOS/DURACION`) a sostener |

```bash
# Gate del escenario objetivo: falla la corrida si p95/err/throughput se pasan
USUARIOS=1500 DURACION_S=60 BASE_URL=http://localhost:4100 node loadtest/carga.mjs; echo "exit=$?"
```

Atajos: `npm run test:load` (carga), `npm run test:load:frontend` (flujo SPA),
`npm run test:load:estres` (barrido de techo, sin gate).
