# Uruleyes — Revisión de código y plan de mejoras

Revisión de los proyectos **`Scrapper/`** (backend: scraper + API Express + Postgres) y
**`app/`** (frontend Preact + Vite). Fecha: 2026-06-13.

Cada hallazgo lleva severidad: 🔴 alta · 🟠 media · 🟡 baja · 🟢 verificado/positivo (sin acción).
Las referencias son `archivo:línea`.

---

## 1. Resumen ejecutivo

El código está **bien estructurado y comentado**, con decisiones de diseño documentadas
(`docs/decisiones-busqueda.md`, `docs/prueba-carga.md`) y ya tiene una batería de pruebas de
carga en `Scrapper/loadtest/`. Los dos puntos más fuertes en seguridad ya están bien resueltos
(ver §2.0). Lo que falta es sobre todo **endurecimiento operativo del API** (manejo de errores,
límites por IP, cabeceras) y **una red de tests automatizados** (hoy no hay ninguno unitario ni
de integración). No se encontraron vulnerabilidades críticas ni inyecciones.

| Área | Estado |
|---|---|
| Inyección SQL | 🟢 No hay (todo parametrizado, tsquery solo alfanumérico) |
| XSS en el front | 🟢 No hay (JSX escapa; iframe con `sandbox` sin `allow-scripts`) |
| Manejo de errores del API | 🟠 Falta middleware central + `pool.on('error')` |
| Rate limiting / DoS | 🟠 Solo back-pressure global, nada por IP |
| Cabeceras de seguridad | 🟠 Sin `helmet` |
| Tests automatizados | 🔴 Inexistentes (este PR agrega la base) |
| Lint | 🔴 Inexistente (este PR lo agrega) |

---

## 2. Seguridad

### 2.0 Lo que ya está bien 🟢 (no romper)

- **Sin inyección SQL.** Todas las queries usan parámetros (`$1, $2…`). El texto que entra a
  `to_tsquery` se arma en `busqueda.ts` **solo con tokens alfanuméricos** (`tokenizar()` usa
  `/[\p{L}\p{N}]+/u`, `comillasTsquery()` elimina comillas simples), así que no puede inyectar
  operadores de tsquery ni romper la sintaxis. La rama de sintaxis explícita usa
  `websearch_to_tsquery`, que nunca tira error de parseo. **Mantener:** cualquier término que
  vaya a `to_tsquery` debe seguir pasando por `tokenizar`.
- **Sin XSS en el front.** Los fragmentos resaltados de `ts_headline` (que vienen con `<b>…</b>`)
  se parsean a JSX en `ResultCard.renderFragmento` (`ResultCard.tsx:10`) — Preact escapa el texto,
  no se usa `dangerouslySetInnerHTML` en ningún lado. El HTML crudo de IMPO se muestra en un
  `<iframe sandbox="allow-popups" srcDoc=...>` **sin `allow-scripts` ni `allow-same-origin`**
  (`RawTexto.tsx:73`), así que el HTML de terceros no ejecuta JS. **Mantener:** NO migrar a
  `dangerouslySetInnerHTML` y NO agregar `allow-scripts` al iframe.
- **Secretos fuera del repo.** `.env` está en ambos `.gitignore`.

### 2.1 🟠 Sin manejo central de errores → fuga de stack traces

`server.ts` define todos los handlers como `async` sin `try/catch` y **no hay middleware de
error** ni `NODE_ENV=production`. En Express 5 una promesa rechazada va al handler por defecto,
que **envía el stack trace al cliente** cuando `NODE_ENV !== 'production'`. Cualquier error de
Postgres (p. ej. el `statement_timeout` de 15 s, o la DB caída) expone rutas internas y detalles
del esquema.

**Fix:**
```ts
// al final de server.ts, después de las rutas
app.use((err, _req, res, _next) => {
  console.error("Error no manejado:", err);
  res.status(500).json({ error: "Error interno" });
});
```
y exportar `NODE_ENV=production` en el deploy.

### 2.2 🟠 Falta `pool.on('error')` → crash del proceso

`db.ts` crea el `Pool` pero no escucha su evento `error`. En `node-postgres`, si un cliente
**idle** del pool recibe un error de red/backend (Postgres reinicia, se corta la conexión), el
pool emite `'error'`; **sin listener, Node lanza la excepción y tira el proceso** del API.

**Fix** en `db.ts`:
```ts
pool.on("error", (err) => console.error("Error en cliente idle del pool:", err));
```

### 2.3 🟠 Sin rate limiting por IP ni cabeceras de seguridad

- El único control es el back-pressure **global** (`MAX_INFLIGHT_BUSQUEDA`/`_LEY` en
  `server.ts:69,162`): un solo cliente abusivo puede consumir todo el cupo y devolver 503 a los
  demás (DoS trivial). Falta un límite **por IP** (`express-rate-limit`).
- No se usa `helmet`: faltan `X-Content-Type-Options: nosniff`, `X-Frame-Options`,
  `Referrer-Policy`, etc.

**Fix:** `app.use(helmet())` + un `rateLimit({ windowMs: 60_000, max: 120 })` sobre `/api`.

### 2.4 🟡 CORS abierto por defecto

`server.ts:25-30`: si `CORS_ORIGIN` no está seteado, se usa `origin: true` (refleja **cualquier**
origen). Está documentado como "solo dev", pero un olvido en producción deja el API abierto a
cualquier sitio. **Fix:** si `NODE_ENV === 'production'` y falta `CORS_ORIGIN`, fallar al arrancar
en lugar de abrir todo.

### 2.5 🟡 API key de Gemini en la query string

`resumenes.ts:35` pasa la key como `?key=${key}`. Es el estándar de Google, pero la URL completa
(con la key) puede quedar en logs de proxies/intermediarios. Preferible el header
`x-goog-api-key: <key>`. Riesgo bajo (corre server-side, en batch).

---

## 3. Posibles bugs

### 3.1 ✅ RESUELTO — Paginación real de `/api/buscar/articulos`

**Era:** `total = ordenados.length` estaba topeado a ~100 (`CANDIDATOS_POR_RAMA = 50` por rama),
así que el contador subestimaba y la paginación nunca pasaba de ~100 hits.

**Ahora** (este PR):
- La rama FTS (la espina dorsal navegable) usa una **ventana de ranking** de hasta
  `CANDIDATOS_FTS` (default 200, env `BUSCAR_CANDIDATOS_FTS`); la semántica sigue siendo un
  complemento acotado (50) porque traer cientos de HNSW es caro y de baja calidad bajo el umbral.
- La fusión RRF se extrajo a `src/ranking.ts` (`fusionarRRF`, pura y **con tests unitarios**).
- `total` = tamaño de la lista fusionada → **toda página es alcanzable** (slice real).
- Nuevo `totalCoincidencias` = conteo honesto (count(*) FTS exacto —solo si la ventana se truncó—
  + hits solo-semánticos). El front muestra "N coincidencias · mostrando las M más relevantes"
  cuando `totalCoincidencias > total` (`Buscador.tsx` `ResultsState`).
- De paso se agregó el helper `intEnv` (guardia de NaN, §3.3) para la nueva env.

### 3.2 🟡 `new RegExp(mal, 'gi')` sin escapar en "¿Quisiste decir?"

`Buscador.tsx:279`: `q.replace(new RegExp(mal, 'gi'), bien)` arma un regex con el token mal
escrito del usuario. Los tokens hoy son alfanuméricos (vienen del tokenizador del backend), pero
si alguno trae un metacarácter el `RegExp` lanza y rompe el render del click. **Fix:** escapar
`mal` (ya existe el patrón en `ResultCard.highlight:19`) o usar `split`/`join`.

### 3.3 🟡 `parseInt(process.env.X ?? '...')` sin guardia de `NaN`

Repetido en `server.ts` (TTLs, `MAX_INFLIGHT_*`, `PORT`) y `db.ts` (pool). Si una variable de
entorno trae basura, `parseInt` devuelve `NaN` y se propaga en silencio:
- TTL `NaN` → `Date.now() > e.hasta` siempre `false` → **las entradas de caché no expiran nunca**.
- `PORT` `NaN` → `listen` falla.

**Fix:** un helper `intEnv(name, def)` que valide con `Number.isFinite` y caiga al default.

### 3.4 🟡 `cacheBusquedaMw` reasigna `res.json` (frágil)

`server.ts:131-145` intercepta `res.json` para publicar el resultado del coalescing. Hoy **todos**
los handlers de `/api/buscar` responden con `res.json`, así que funciona; pero si alguno respondiera
con `res.send`/`res.end`, la promesa de single-flight queda colgada hasta el evento `close` y la
respuesta no se cachea. Es correcto pero acoplado a una invariante implícita. Cubrir con un test
(ver §4) y/o documentar la invariante.

### 3.5 🟡 `TextTab` asume `versions[0]` existe

`TextTab.tsx:36-37` hace `versions[0].id` y `versions[versions.length - 1].id` sin chequear vacío.
`detalleANorma` siempre crea una versión, pero una `NormaDetalle` con `versiones: []` rompería el
render. Defensa barata: early-return si no hay versiones.

### 3.6 🟡 Detección de decreto por substring

`decretos.ts:84`: `/decreto/i.test(titulo)` matchea "decreto" en cualquier parte del `<title>`. El
comentario describe el título real ("Decreto N…"); hoy funciona porque la página de login es
"Ingreso - IMPO", pero es más laxo que lo documentado. Aceptable; anotarlo.

### 3.7 🟢 Verificados sin problema

- Fechas en el front usan `getUTC*` de forma coherente con fechas ISO `YYYY-MM-DD`.
- Upserts idempotentes (`ON CONFLICT`) en backfill/diario/textos/decretos: correctos.
- El truco `xmax = 0` para distinguir nueva vs. existente (`diario.ts:43`): correcto.
- Concurrencia con `indice++` en `textos.ts:145`: el modelo single-thread de JS lo hace seguro.

---

## 4. Tests

> Estado actual: **0 tests**. Este PR deja la infraestructura (Vitest + un comando único) y un
> primer set de tests unitarios sobre las funciones puras de mayor valor. Abajo, el plan completo.

### 4.1 Tests unitarios (rápidos, sin dependencias externas)

**Scrapper** — lógica pura, alto valor, fácil de aislar:

| Módulo | Qué testear |
|---|---|
| `busqueda.ts` (`interpretarQuery`) | Nº de ley exacto ("ley 19.889", "19889", "ley nº 18.331"); rangos de fecha ("después de 2020", "entre 2018 y 2020", "antes de 1995", "en 2019"); expansión de sinónimos (inquilino→arrendatario); stopwords de dominio ("leyes del 2024" → solo filtro de fecha); sintaxis explícita (`"frase"`, `OR`, `-término`) que evita sinónimos; corrección de typos vía el `corrector` inyectable (mock). **Es el corazón del buscador y es 100 % puro.** |
| `utils.ts` (`extraerFuenteId`) | String, número, vacío, faltante, `Numero_de_Ley = "0"`. |
| `normalizar.ts` (`parsearHtmlImpo`) | HTML de ejemplo de IMPO → título, fechas, artículos, notas, firmantes; detección de "Acceso no válido"; `fechaPayload` ISO vs DD-MM-YYYY. |
| `embeddings-core.ts` (`vectorALiteral`) | Formato de literal pgvector. |

**app** — funciones puras de adaptación y el motor de diff:

| Módulo | Qué testear |
|---|---|
| `data/norma-versions.ts` (`diffWords`, `diffVersions`, `versionAtDate`) | Diff palabra a palabra (add/del/igual); "ver a fecha" elige la versión correcta. Motor con lógica real. |
| `data/buscar.ts` (`hitANorma`, `articuloHitANorma`, `detalleANorma`) | Mapeo de hit→Norma; armado de `fuenteUrl` con/sin año; limpieza de `<b>` del fragmento; `separarTituloArticulo`. |

Ejemplos ya implementados en `Scrapper/src/__tests__/` y `app/src/__tests__/`.

### 4.2 ✅ HECHO — Tests de integración del API (contra Postgres real)

**Refactor de testabilidad (resuelto):** `server.ts` ya no llama `app.listen()` al importarse.
Ahora expone `export function crearApp()` (devuelve la app configurada: CORS + rutas + middleware
de error) y `iniciarServidor()`, y el `listen()` está detrás de `if (require.main === module)` — así
`supertest` importa la app sin abrir un puerto. De paso se agregaron dos fixes de §2: el **middleware
de error central** (no filtra stack traces) y `pool.on('error')` en `db.ts`.

**Tests** (`src/__tests__/api.int.test.ts`, 13 casos con `supertest`): migra el esquema, siembra 2
leyes + 3 artículos y verifica `/health`; paginación de `/api/raw/*`, `/api/leyes`; detalle con
artículos + caché `X-Cache: MISS→HIT`; `404`/`400`; búsqueda de leyes (fragmento `<b>`, modo
`filtros` por nº de ley, sinónimo inquilino→arrendatario); búsqueda de artículos con **paginación
real** (`pageSize=1`, página 2 trae otro artículo) + `totalCoincidencias ≥ total`; degradación a FTS
puro (`semantica:false` sin embeddings) y caché de búsqueda `MISS→HIT`.

**Cómo se corren** (sin necesitar una DB pre-provisionada): `scripts/con-pg-efimero.sh` levanta un
Postgres **descartable** (cluster propio vía `initdb`, sin Docker ni privilegios; el usuario del SO
es superusuario del cluster, así que las migraciones crean `unaccent`/`pg_trgm`/`vector`), exporta
`TEST_DATABASE_URL` y limpia al salir. Disponibles como:
- `npm run test:int` — usa la `TEST_DATABASE_URL` que le pases.
- `npm run test:int:efimero` — levanta la base efímera y corre lo anterior.
- `./test-all.sh --int` — usa `TEST_DATABASE_URL` si está; si no y hay `initdb`, va por la efímera.

Los `*.int.test.ts` se separan por sufijo: el runner unitario (`npm test`) los **excluye** y van por
`vitest.int.config.ts`. Si no hay DB ni `initdb`, el `describe` se auto-saltea (no rompe el verde).

**Back-pressure y coalescing (cubiertos):** `crearLimitador` y `cacheBusquedaMw` se extrajeron a
`src/middleware.ts` (sin dependencia de DB) y se testean en unidad (`src/__tests__/middleware.test.ts`,
sin Postgres, deterministas): el limitador devuelve `503 + Retry-After` al superar el cupo en vuelo y
libera el slot al terminar; el coalescing hace que 2 requests idénticas concurrentes compartan UN
cómputo (`X-Cache: MISS` + `COALESCED`) y la tercera se sirva de caché (`HIT`); un 4xx no se cachea.

### 4.3 Pruebas de carga (ya existen — formalizarlas)

`Scrapper/loadtest/` ya tiene `carga.mjs` (open model), `estres.mjs` (closed loop),
`carga-frontend.mjs` y `techo-frontend.mjs`, documentadas en `docs/prueba-carga.md` (objetivo:
1500 consultas/min).

**✅ Umbrales de pase/fallo (hecho):** `loadtest/umbrales.mjs` define umbrales (todos override por
env): `UMBRAL_ERR_RATE` (1%), `UMBRAL_P95_BUSQUEDA_MS` (1500), `UMBRAL_P95_LEY_MS` (500),
`UMBRAL_THROUGHPUT_PCT` (95% del caudal ofrecido). Los escenarios **realistas** `carga.mjs` y
`carga-frontend.mjs` evalúan la corrida e imprimen un veredicto, y **salen con código ≠ 0** si no se
cumplen → gate de CI nocturno (verificado end-to-end contra el server real: pasa/exit 0 y falla/exit 1).
Los barridos `estres.mjs`/`techo-frontend.mjs` quedan exploratorios (no gatean). Scripts:
`npm run test:load`, `test:load:frontend`, `test:load:estres`. Los resultados crudos se guardan
fechados en `loadtest/resultados/`.

NO van en el comando de test por defecto (necesitan API + DB vivos y tardan minutos): se corren
aparte (`npm run test:load`).

### 4.4 Lo que conviene priorizar

1. ~~Unitarios de `busqueda.ts` e `interpretarQuery`~~ ✅ hecho.
2. ~~Refactor `crearApp()` + integración del API~~ ✅ hecho.
3. ~~Umbrales de pase/fallo en las pruebas de carga existentes (§4.3)~~ ✅ hecho.

---

## 5. Calidad y mantenibilidad (no bloqueante)

- **`server.ts` (784 líneas)**: extraer los handlers de búsqueda y los helpers de caché/paginación
  a módulos (`rutas/busqueda.ts`, `cache.ts`). Facilita el testeo y la lectura.
- **Validación de entrada**: centralizar el parseo de query params con `zod` (hoy `parseQ`,
  `parsePaginacion` lo hacen a mano y disperso).
- **Logging**: todo es `console.log`. En producción conviene `pino` con niveles y salida JSON.
- **Healthcheck de readiness**: `/health` solo devuelve `{ok:true}`. Agregar `/health/ready` que
  haga `SELECT 1` para que el orquestador no enrute tráfico a una instancia sin DB.
- **Constantes duplicadas** back/front (`PAGE_SIZE=20`, `MAX_PAGE_SIZE=100`). Documentar el
  contrato (no hay tipos compartidos entre proyectos; un paquete de tipos compartido sería ideal
  pero es overkill hoy).
- **`tsconfig` del Scrapper** no tiene `noUnusedLocals`/`noUnusedParameters` (el de `app` sí).
  Alinear para que el typecheck sea igual de estricto en ambos.

---

## 6. Tooling agregado en este PR

### ESLint (ambos proyectos)
- `Scrapper/eslint.config.js` y `app/eslint.config.js` (flat config, `typescript-eslint`).
- `app` agrega además reglas de hooks de Preact/React.
- Scripts: `npm run lint` (y `lint:fix`) en cada proyecto.

### Vitest (ambos proyectos)
- `*/vitest.config.ts` + tests en `*/src/__tests__/`.
- Scripts: `npm run test`, `npm run test:watch`, `npm run typecheck`.

### Un solo comando para correr todo
Desde la raíz del workspace:
```bash
./test-all.sh            # typecheck + lint + unit tests de AMBOS proyectos
./test-all.sh --int      # + integración del API (Postgres efímero automático si hay initdb)
./test-all.sh --load     # + pruebas de carga (necesita API viva)
```
También expuesto como `npm test` vía el `package.json` raíz. El script falla (exit ≠ 0) ante el
primer stage que no pase, e imprime un resumen por proyecto/etapa.

### Integración del API (supertest + Postgres real)
- `server.ts` → `crearApp()` / `iniciarServidor()` + guard `require.main === module`.
- `Scrapper/src/__tests__/api.int.test.ts` (13 casos), `vitest.int.config.ts`.
- `Scrapper/scripts/con-pg-efimero.sh` — Postgres descartable sin Docker ni privilegios.
- Scripts: `npm run test:int` (con `TEST_DATABASE_URL`) y `npm run test:int:efimero`.

---

## 7. Checklist accionable

**Seguridad / robustez (hacer pronto)**
- [x] Middleware de error central en `server.ts` (§2.1) — falta solo `NODE_ENV=production` en deploy.
- [x] `pool.on('error', …)` en `db.ts` (§2.2).
- [ ] `helmet()` + rate limit por IP en `/api` (§2.3).
- [ ] Exigir `CORS_ORIGIN` en producción (§2.4).

**Bugs**
- [x] Paginación real en `/api/buscar/articulos` + `totalCoincidencias` (§3.1).
- [ ] Escapar el regex de "¿quisiste decir?" (§3.2).
- [~] Helper `intEnv` con guardia de `NaN` (§3.3) — agregado y usado en la nueva env;
  resta aplicarlo a las demás `parseInt(process.env…)` de `server.ts`/`db.ts`.

**Tests / tooling**
- [x] ESLint en ambos proyectos.
- [x] Vitest + primeros unitarios + comando único.
- [x] Refactor `crearApp()` + integración con `supertest` + Postgres efímero (§4.2).
- [x] Umbrales de pase/fallo en `loadtest/` (gate de CI) (§4.3).
</content>
