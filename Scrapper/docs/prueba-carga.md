# Prueba de carga del API — 1500 consultas/min

Objetivo: validar que el API (`src/server.ts`) soporta **1500 consultas de usuarios
por minuto** en un escenario realista, donde **cada usuario hace una búsqueda y luego
consulta 1 o 2 normativas**. Medir, encontrar el techo y proponer mejoras.

## Metodología

Dos scripts en Node puro (sin dependencias — `fetch` y `worker` nativos, Node ≥18):

> 📌 **Prueba desde el frontend (`../app`)**: ver la sección
> [Prueba desde el aplicativo hermano](#prueba-desde-el-aplicativo-hermano-app) al final —
> reproducir el flujo real de la SPA destapó un cuello que el test directo no veía.

| Script | Modelo | Para qué |
|---|---|---|
| `loadtest/carga.mjs` | **Llegada abierta** (open model): los usuarios entran distribuidos a lo largo de la ventana | Reproducir el objetivo "lo más parecido a la vida real" |
| `loadtest/estres.mjs` | **Bucle cerrado** (closed loop): N workers martillando sin pausa | Encontrar el techo de throughput y la saturación |

Flujo de cada usuario simulado (idéntico al real):
1. `GET /api/buscar/articulos?q=…` — búsqueda híbrida (FTS + semántica).
2. *Think time* 300–900 ms ("lee" los resultados).
3. `GET /api/leyes/:fuenteId` para 1–2 leyes (60 % consulta 2, 40 % consulta 1),
   tomadas de los resultados reales de su búsqueda.

37 queries realistas en español (conceptuales, coloquiales, con nº de ley, con fechas
y con typos para ejercitar el corrector): `despido indirecto`, `licencia por maternidad`,
`ley 19889`, `después de 2020 teletrabajo`, `despdio sin causa`, etc.

**Entorno de la prueba**: máquina local de 4 cores, Postgres 18.4, corpus real
(4 755 leyes, 37 045 artículos, **100 % con embedding** → la rama semántica corre en
todas las búsquedas). Instancia dedicada en `:4100`.

Cómo reproducir:

```bash
PORT=4100 npx tsx src/server.ts &                 # instancia aislada
# escenario objetivo (1500 usuarios en 60 s):
USUARIOS=1500 DURACION_S=60 BASE_URL=http://localhost:4100 node loadtest/carga.mjs
# barrido de techo:
for C in 20 50 100 200; do CONCURRENCIA=$C DURACION_S=12 node loadtest/estres.mjs; done
```

Los resultados crudos quedan en `loadtest/resultados/`.

## Resultado del objetivo (1500 usuarios / 60 s)

`reqTotal = 3775` (1500 búsquedas + 2275 consultas de ley) → **62 req/s**, **1476 búsquedas/min**.

| Etapa | reqs | errores | p50 | p90 | p95 | p99 | max |
|---|---|---|---|---|---|---|---|
| búsqueda | 1500 | **0** | 16.5 ms | 32.5 ms | 45.6 ms | 74.5 ms | 216 ms |
| ley | 2275 | **0** | 6 ms | 19.9 ms | 26.7 ms | 41.6 ms | 89 ms |

- **Concurrencia máxima observada: 8.** Con llegada uniforme (1 usuario cada 40 ms) y
  respuestas de ~20 ms, casi no hay solapamiento.
- **CPU del server: prácticamente ociosa** durante todo el minuto.

> ✅ **Veredicto: el objetivo se cumple con amplísimo margen.** A caudal parejo, 1500/min
> ni despeina al sistema. El primer hit tras arrancar tarda ~2,5 s (carga única del modelo
> de embeddings en memoria); luego queda caliente.

## Techo real (closed-loop) y saturación

| Concurrencia | req/s total | búsquedas/min | búsqueda p50 | búsqueda p99 | ley p50 |
|---|---|---|---|---|---|
| 20  | 122 | 2 845 | 259 ms | 438 ms | 92 ms |
| 50  | 148 | 3 455 | 592 ms | 731 ms | 166 ms |
| 100 | 150 | 3 534 | 1 250 ms | 1 457 ms | 282 ms |
| 200 | 166 | 3 870 | 2 247 ms | 2 682 ms | 485 ms |

El throughput se **estanca en ~150 req/s** (~3 500 búsquedas/min) mientras la latencia
**crece linealmente con la concurrencia**: agregar workers ya no produce más trabajo, solo
encola. Es el patrón clásico de saturación.

**Causa raíz — CPU del embedding de la query.** Cada `/api/buscar/articulos` vectoriza el
texto con el modelo local `multilingual-e5-small` (ONNX) *en el mismo proceso*. Medido bajo
ráfaga C=100: el server consume **293 % de CPU ≈ 3 de los 4 cores** haciendo inferencia.
El endpoint de búsqueda satura primero; el de ley (solo DB) es ~5× más barato pero también
se degrada porque comparte event loop y pool con la búsqueda.

> ⚠️ **El margen sobre el objetivo es ~2,4×** (techo ~3 500 vs objetivo 1 500 búsquedas/min).
> A caudal parejo sobra, pero el tráfico real es a **ráfagas**: un minuto pico de 3× (p. ej.
> una ley en las noticias) cae sobre el acantilado de latencia (p50 > 1 s a C=100). No hay
> *back-pressure*: bajo sobrecarga las requests se encolan hasta el timeout en vez de
> rechazarse rápido.

## Cuellos de botella detectados

1. **Embedding de la query en proceso (dominante).** CPU-bound, ~3 cores bajo carga; fija el
   techo en ~150 req/s en esta máquina de 4 cores.
2. **`pg.Pool` con `max` por defecto = 10** (`src/db.ts` no lo configura). No molesta en el
   objetivo, pero limita la rama de DB bajo ráfaga y al escalar procesos.
3. **Sin caché.** Las queries populares se reembeben y se re-consultan cada vez; el detalle
   de ley (casi inmutable) se rearma en cada request.
4. **Sin límite de concurrencia / back-pressure**: la sobrecarga degrada a todos por igual en
   vez de descartar exceso (503 rápido).
5. **Sin compresión** de `texto_completo` (decenas de KB por ley) — más latencia de red.

## Plan de mejoras (priorizado)

### Alto impacto / bajo costo
- [ ] **Caché LRU de embeddings de query.** La distribución de queries es muy sesgada; cachear
  el vector de las más comunes evita la inferencia (el costo dominante). Win inmediato sobre el
  techo. (~20 líneas en `embeddings.ts` + uso en `server.ts`.)
- [ ] **Subir `pool.max`** a 20–30 en `src/db.ts` y agregar `statement_timeout`. Trivial.
- [ ] **Caché HTTP del detalle de ley** (`/api/leyes/:id`): `Cache-Control` + LRU en memoria.
  Las leyes normalizadas cambian rara vez; absorbe gran parte de los 2 275 req/min del objetivo.

### Medio
- [x] **Sacar la inferencia del event loop**: pool de `worker_threads` para que la búsqueda no
  bloquee al resto y se pueda escalar la inferencia por separado.
- [x] **Reverse proxy (nginx/Caddy) delante**: gzip de respuestas grandes, caché de búsquedas
  "calientes" por querystring, TLS — sin gastar CPU del Node. *(configs en `deploy/`)*
- [x] **Back-pressure**: limitar in-flight y responder `503` rápido al exceder, para que los
  picos no derrumben la latencia de todos.

### Escalado (cuando aparezcan picos reales sostenidos > ~3×)
- [ ] **Réplicas del API** (cluster / contenedores) detrás del proxy; con la inferencia ya
  movida a un servicio aparte, las réplicas escalan barato la rama FTS/DB.
- [ ] **PgBouncer** si se multiplican procesos para no agotar conexiones de Postgres.
- [ ] Repetir esta prueba en el hardware de producción (estos números son de una máquina de 4
  cores; el techo escala ~lineal con cores disponibles para la inferencia).

## Mejoras de alto impacto — implementadas y re-medidas

Se implementaron las tres de bajo costo y se repitió la prueba (2026-06-13):

1. **Caché LRU de embeddings de query** (`embeberConsulta` en `src/embeddings.ts`, tope 1000):
   evita re-embeber la misma consulta — saca la inferencia ONNX del camino caliente.
2. **`pg.Pool` configurable** (`src/db.ts`): `max=25` (antes 10) + `statement_timeout=15s`,
   vía `DB_POOL_MAX`/`DB_STATEMENT_TIMEOUT_MS`.
3. **Caché del detalle de ley** (`/api/leyes/:id` en `src/server.ts`, LRU+TTL 5 min, tope 2000)
   con `Cache-Control` y header `X-Cache: HIT|MISS`.

### Objetivo 1500/60s (después)

| Etapa | p50 | p99 (antes → después) |
|---|---|---|
| búsqueda | 17.7 ms | 75 → **51 ms** |
| ley | 2.8 ms | 42 → **30 ms** |

(El objetivo ya pasaba; no estaba saturado, así que la mejora acá es modesta.)

### Techo (después) — donde se ve el salto

| Concurrencia | req/s (antes → después) | búsqueda p50 (antes → después) |
|---|---|---|
| 20  | 122 → **630** | 259 → **51 ms** |
| 50  | 148 → **659** | 592 → **131 ms** |
| 100 | 150 → **717** | 1 250 → **271 ms** |
| 200 | 166 → **671** | 2 247 → **646 ms** |

**El techo pasó de ~150 a ~700 req/s (≈4,7×)** y la latencia bajo ráfaga cayó ~5×, con 0
errores. La CPU del proceso Node cae a ~nada bajo carga (ya no recomputa embeddings); el
trabajo restante lo absorbe Postgres → el próximo cuello, si aparece, será la DB.

> ⚠️ **Caveat de medición:** `estres.mjs` usa ~17 queries distintas, así que tras el
> calentamiento la caché de embeddings acierta casi al 100 % — los ~700 req/s son un techo
> *optimista*. Con tráfico real (más variedad de consultas) el hit-rate baja y el techo real
> queda entre 150 y 700 según cuán repetidas sean las búsquedas. Aun así, la distribución de
> queries siempre es sesgada, por lo que la ganancia es grande en cualquier caso.

## Mejoras de medio plazo — implementadas y re-medidas

Se implementaron las tres (2026-06-13):

1. **Pool de `worker_threads` para la inferencia** (`src/embeddings-core.ts` +
   `src/embeddings-worker.ts` + pool en `src/embeddings.ts`, `EMBED_WORKERS=2` por defecto):
   los embeddings de query corren fuera del event loop principal del API. El núcleo de
   inferencia se aisló (sin `db`) para que los workers no abran un pool de Postgres. Degrada
   a inferencia en proceso si el spawn falla (nunca fatal).
2. **Back-pressure** (`src/server.ts`, `MAX_INFLIGHT_BUSQUEDA=150`): limita requests en vuelo
   en `/api/buscar/*`; al exceder responde `503` + `Retry-After` al instante.
3. **Reverse proxy** (`deploy/Caddyfile` y `deploy/nginx.conf`): TLS, gzip de respuestas
   grandes, caché de búsquedas calientes por querystring y balanceo para sumar réplicas.

### Verificación

- **Workers**: el server loguea `⚙ Pool de embeddings: 2 worker(s).` al arrancar; las
  búsquedas con miss de caché resuelven por worker (~50 ms) sin tocar el event loop.
- **Back-pressure**: ráfaga de **600 búsquedas simultáneas → 150 `200` + 450 `503`** (corte
  exacto en el cap). El exceso se rechaza al instante en vez de encolarse hasta el timeout.
- **Techo (sin regresión)**: con workers + back-pressure el throughput se mantiene en
  ~635/686/734 req/s a C=20/50/100 (búsqueda p99 112/230/385 ms), igual o mejor que solo con
  cachés.
- **Bajo sobrecarga (C=300)**: el back-pressure descarta ~3 500 búsquedas con `503`, pero las
  servidas mantienen p50 203 ms y la rama de ley queda intacta (0 errores, p50 97 ms) — el
  sistema se protege en vez de colapsar.

## Techo realista — queries variadas (no cacheadas)

El ~700 req/s de arriba era *optimista*: el barrido usaba ~17 queries → la caché de embeddings
acertaba casi al 100 %. Para un número honesto, `estres.mjs` ahora **genera ~600 consultas
legales distintas** (temas × matices + año/nº de ley) y las muestrea con dos distribuciones
(env `DISTINCT`/`ZIPF`): **uniforme** (`ZIPF=0`, ~0 % aciertos de caché — peor caso absoluto) y
**realista** (`ZIPF=1`, pocas populares + cola larga, como el tráfico real).

Medido con `EMBED_WORKERS=2` (2 workers de inferencia):

| Distribución | C=20 | C=50 | C=100 | búsqueda p50 @C=100 | búsq/min @C=100 |
|---|---|---|---|---|---|
| **Uniforme** (peor caso) | 167 req/s | 289 | **509** | 369 ms | ~11 900 |
| **Realista** (Zipf) | 590 req/s | 614 | **603** | 322 ms | ~14 000 |
| *(solo populares, cacheado)* | 635 | 686 | 717 | 271 ms | ~17 000 |

**El techo realista es ~600 req/s** (~14 000 búsquedas/min) y aun el **peor caso sin caché es
~500 req/s** (~12 000 búsquedas/min). Ambos están **~8–9× por encima del objetivo** de 1 500
búsquedas/min → margen amplio incluso si cada consulta fuera única.

### Hallazgos de la prueba realista

- **La caché aporta, pero no es imprescindible**: la diferencia entre todo-cacheado (~700) y
  todo-miss (~500) es modesta; el sistema aguanta el objetivo aun con 0 % de aciertos.
- **El cuello con miss es el pool de inferencia, no la CPU**: a 2 workers el proceso usa CPU
  con holgura; las búsquedas miss esperan turno de worker.
- **Más workers NO es mejor en 4 cores**: subir a `EMBED_WORKERS=4` *bajó* el peor caso de
  509 → 191 req/s y disparó la latencia. ONNX ya usa varios hilos intra-op por worker, así que
  4 workers sobre-suscriben los 4 cores y thrashean. **`EMBED_WORKERS=2` es el óptimo acá**
  (regla práctica: ~cores/2). En hardware con más cores conviene re-barrer este parámetro.

## Conclusión

El API **cumple el objetivo de 1500 consultas/min sobradamente** — con tráfico realista el
techo es ~600 req/s (~14 000 búsquedas/min), ~9× el objetivo, y ~500 req/s aun en el peor caso
sin caché. Con las mejoras de **alto impacto** el techo subió ~4,7× (≈150 → ≈700 req/s con
queries repetidas); las de **medio plazo** lo blindan para picos: la inferencia ya no bloquea el API (workers), la sobrecarga se descarta limpio en vez
de derrumbar la latencia (back-pressure) y queda el reverse proxy listo para TLS + gzip +
réplicas. El escalado horizontal (varias instancias detrás del proxy + PgBouncer) recién hace
falta ante picos sostenidos muy por encima del objetivo; está documentado en `deploy/`.

---

## Prueba desde el aplicativo hermano (`../app`)

El frontend (`../app`) es un SPA Vite+Preact: el navegador pega **directo** a la API (sin SSR
ni BFF). Así que "probar desde el aplicativo" = reproducir fielmente las llamadas HTTP que hace
la app. Mapeadas desde `../app/src/data/buscar.ts` y `../app/src/pages/{Buscador,Norma}.tsx`:

- **Búsqueda** — scope **por defecto `'leyes'`** → `GET /api/buscar/leyes` (FTS puro, **sin**
  semántica), `pageSize=20`. Una fracción de usuarios usa la pestaña *artículos* →
  `GET /api/buscar/articulos` (FTS+semántica).
- **Abrir 1-2 normativas** (click en una card → página Norma) → `GET /api/leyes/:fuenteId`.

Script: `loadtest/carga-frontend.mjs` (mismo modelo de llegada y think time que `carga.mjs`;
mezcla de scopes vía `PCT_ARTICULOS`, default 25 %).

```bash
USUARIOS=1500 DURACION_S=60 BASE_URL=http://localhost:4100 node loadtest/carga-frontend.mjs
```

### 🔴 Hallazgo: el endpoint por defecto del frontend colapsaba

Los tests directos previos pegaban a `/api/buscar/articulos`. **El frontend usa
`/api/buscar/leyes` por defecto**, que nunca se había medido bajo la carga objetivo. Resultado
de la primera corrida (1500/60s, flujo frontend):

| | usuarios OK | concurrencia máx | búsqueda p50 | 503 |
|---|---|---|---|---|
| **antes del fix** | **776 / 1500** | 276 | **3 700 ms** | 724 |

**Causa raíz** (confirmada con micro-benchmark SQL): `/api/buscar/leyes` hacía `ts_headline`
sobre el `texto_completo` **entero** de cada ley (hasta cientos de KB). `ts_headline`
re-tokeniza el texto que recibe:

| variante del fragmento | ms/query |
|---|---|
| `ts_headline` sobre texto_completo (original) | **280–453 ms** |
| `ts_headline` sobre `left(texto, 6000)` | **15–21 ms** |
| sin headline | 1–2 ms |

A ~19 búsquedas-de-leyes/s × ~300 ms cada una, el endpoint saturaba y el back-pressure
empezaba a tirar 503. `/api/buscar/articulos` no sufría porque resalta sobre el texto del
artículo (chico), no de la ley entera.

### ✅ Fix aplicado

En `src/server.ts`, `/api/buscar/leyes` ahora acota el `ts_headline` a un prefijo:
`left(coalesce(texto_completo, titulo, ''), 8000)`. ~10-20× más rápido; el fragmento sigue
siendo útil para casi todas las leyes (las muy grandes pierden el resaltado solo si el término
aparece más allá de los 8000 caracteres — el título pesa A igual). Sin cambios de schema.

> **Actualización (2026-08-09) — el prefijo se reemplazó por el artículo que matchea.**
> La salvedad de arriba ("las muy grandes pierden el resaltado") resultó ser un problema de UX
> mucho más extendido de lo que sugiere: medido sobre 25 consultas reales, **solo el 59% de los
> resultados del top-5 traía fragmento resaltado**. Las normas grandes rankeaban #1 y mostraban
> un snippet irrelevante (el Artículo 1). Casos concretos: "posesión notoria" aparece en el
> char 10.252 del Código Civil, "auxiliatoria de pobreza" en el 39.210 de la ley 16134.
>
> El fix NO fue subir el tope (eso re-rompe la carga medida en este documento), sino aplicar la
> misma idea que ya hacía que `/api/buscar/articulos` no sufriera: **resaltar sobre el texto del
> artículo (chico), no de la ley entera.** `detallesLeyes()` ahora hace un `LEFT JOIN LATERAL`
> contra `leyes_articulos` (que ya tenía `fuente_id` + GIN sobre `tsv`) tomando el artículo de
> mayor `ts_rank`, con `COALESCE` al prefijo histórico cuando ningún artículo matchea.
>
> Resultado medido (25 consultas reales, top-5): **59% → 86%** de resultados con resaltado, 15
> consultas mejoraron y **ninguna empeoró**. En una página de 20 resultados sobre el corpus real
> (8 iteraciones): resaltado **6/20 → 17/20** y mediana **30ms → 15ms** — es más rápido que el
> prefijo porque tokeniza un artículo (~2 KB) en vez de 8000 chars de cada ley.
>
> El texto del artículo va acotado a `ARTICULO_MAX_CHARS = 8000` por los artículos patológicos
> (anexos tragados como un solo artículo; el peor es el art. 5 de la ley 15684, con 718.633
> chars) que por sí solos cuestan ~85ms de headline. Curva medida del tope: 8.000 → 17/20 a
> 15ms · 20.000 → 19/20 a 47ms · 50.000 → 20/20 a 39ms · sin tope → 20/20 a 115ms. Se eligió
> 8.000 por ser el único que domina al estado previo en los dos ejes a la vez.
>
> **Gotcha al medir `ts_headline`**: un benchmark con `count(*)` a secas MIENTE (da ~0,5ms).
> Postgres elimina la proyección como código muerto si nadie usa la columna; hay que forzar el
> cálculo, p. ej. `count(*) FILTER (WHERE fragmento LIKE '%<b>%')`.

### Resultados después del fix (flujo frontend)

| Escenario | usuarios OK | conc. máx | leyes p50/p99 | artículos p99 | ley p50 |
|---|---|---|---|---|---|
| **Objetivo** 1500/60s | **1500 / 1500** | 27 | 31 / 183 ms | 3,5 s¹ | 1,7 ms |
| **Ráfaga 3×** 1500/20s | **1500 / 1500** | 33 | 37 / 217 ms | 238 ms | 2,7 ms |
| **Ráfaga ~7,5×** 1500/8s | 901 / 1500² | 408 | 716 ms (p50) | 3,4 s | 21 ms |

¹ Cola de la rama semántica con caché fría; desaparece (p99 238 ms) una vez calentada, ver 3×.
² El back-pressure descartó 599 búsquedas con `503`; las servidas siguieron razonables y la
ruta de **ley quedó 0 errores** — degradación con gracia, no colapso.

### Conclusión del flujo frontend

Probar **desde el camino real del frontend** destapó un cuello que el test directo no veía: el
endpoint por defecto (`/api/buscar/leyes`) hundía el objetivo por el `ts_headline` sobre el
texto completo. Con el fix, el flujo del frontend **cumple 1500/min con 0 errores y aguanta 3×
en ráfaga**; más allá (~7,5×) el back-pressure descarta limpio sin tumbar el servicio.
Próximo punto a pulir si crece la pestaña *artículos*: la cola de la rama semántica con caché
fría (precalentar o cachear respuestas de búsqueda).

### ✅ Cola de la rama semántica con caché fría — resuelta

El punto pendiente (la cola de `/api/buscar/articulos` con caché fría: p99 ~3,5 s en el
arranque) se atacó en tres frentes (`src/embeddings.ts` + `src/server.ts`):

1. **Pre-calentamiento al arrancar** (`precalentarConsultas`): el server carga el modelo en
   los workers y deja cacheadas ~23 consultas populares (pasadas por `interpretarQuery` para
   usar la misma clave que los requests reales). Así el primer usuario no paga la carga
   perezosa del modelo (~2-4,6 s). No bloquea el `listen`; no fatal.
2. **Single-flight en `embeberConsulta`**: requests de la misma query no cacheada comparten una
   sola inferencia en vez de encolar N en los workers (evita el thundering herd de inferencias).
3. **Caché de respuestas de búsqueda + coalescing** (middleware `cacheBusquedaMw`, antes del
   back-pressure): la misma query repetida se sirve de caché (FTS + pgvector + RRF completos,
   TTL 60 s); N requests idénticas concurrentes comparten UN cómputo. Un hit/coalesced no
   consume cupo de in-flight. Header `X-Cache: HIT|COALESCED|MISS`.

Resultados (server recién arrancado, caché fría):

| | búsqueda artículos p99 | thundering herd (200 idénticas) |
|---|---|---|
| antes | **3 468 ms** | 150 OK + 50 `503`, p50 1 183 ms |
| después | **107–136 ms** | **200 OK (0 errores)**, p50 218 ms |

El flujo frontend completo (objetivo 1500/60s y ráfaga 3×) corre ahora con **0 errores** y
`buscarArticulos` p99 ~130 ms aun con el server recién levantado.

### ✅ Back-pressure también en el detalle de ley (`/api/leyes/:id`)

El barrido de techo mostró que, en el colapso (>~25k usuarios/min), el cuello no era la
búsqueda (protegida) sino el **detalle de ley, que no tenía back-pressure**: inundaba el pool
de Postgres y sus requests se encolaban hasta el timeout. Se le aplicó el mismo patrón que a
la búsqueda (`src/server.ts`):

- `servirLeyCacheada` (caché) corre **antes** del limitador → un hit no gasta cupo.
- `limitarLey` = back-pressure con cap `MAX_INFLIGHT_LEY` (default **200**, configurable por env).

**Funciona out-of-the-box, sin configurar nada** (el default ya es razonable). Validado con
600 GET `/api/leyes/:id` simultáneos a leyes distintas (fuerzan DB): **263 servidas (200) +
337 `503` al instante, p99 543 ms, 0 timeouts** — antes esa inundación daba colas de ~19 s.
Con esto, pasado el techo el servicio **degrada con gracia** (descarta exceso rápido) en vez
de tumbarse, igual que la búsqueda.

### Re-medición del techo tras el back-pressure de ley

El back-pressure en `/api/leyes/:id` **no sube la capacidad** (no era ese su objetivo): el
techo de proceso de UNA instancia sigue siendo **~1000–1100 req/s ≈ 24 000–26 000 usuarios/min**
(corridas limpias: 1011, 1013, 1088 req/s con 0 errores y p99 ~1–2 s en el borde). Lo que
mejora es la **forma de fallar** pasado el techo (ya validado: 600 GET ley simultáneos → 503
limpios, 0 timeouts, en vez de colas de ~19 s).

⚠️ **Caveat de medición**: en esta máquina de 4 cores el generador de carga comparte CPU con
el server, así que justo en el borde (~24–26k/min) las corridas son **no determinísticas** —
si el proceso cliente sufre un stall, su backlog de llegadas programadas se dispara de golpe
(ráfaga artificial, `conc` de miles) y "colapsa" la corrida; smooth, la misma carga pasa
limpia. El número confiable es la capacidad sostenida ~1000–1100 req/s.

**Importante (límite real más allá del techo)**: cuando la llegada supera la capacidad, el
cuello deja de ser la aplicación y pasa a la **cola de aceptación TCP del kernel**: las
conexiones esperan en el backlog y el cliente las corta por timeout *antes* de que el
back-pressure de la app pueda rechazarlas (por eso a 30k/min se ven timeouts y no 503). El
back-pressure solo descarta lo que **llega** al handler. Para cortar a nivel conexión hace
falta el **reverse proxy** (límites de conexión/cola, configs en `deploy/`) o **escalar
horizontalmente** — ambos ya documentados. Medir el techo "verdadero" requiere el generador
en otra máquina y/o el proxy adelante.
