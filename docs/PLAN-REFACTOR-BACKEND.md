# Plan de refactor del backend — server.ts monolito

> Documento de trabajo acordado el 2026-07-24. Retomar mañana, etapa por etapa.
> Ejecución: por etapas, con OK del usuario en **cada** una. Cada etapa es un PR que
> cierra con `./test-all.sh --int` en verde + `/security-review` sobre el diff.

## 1. El problema

`Scrapper/src/server.ts` es un monolito de **2100 líneas** (el 22% de todo `src/`). Adentro:

- Dos handlers gigantes: `crearHandlerBuscarLeyes` (~500 líneas) y
  `crearHandlerBuscarArticulos` (~300), que **anidan 16 funciones-closure** mezclando
  armado de SQL + `pool.query` + `res.json` en una sola función.
- Todo junto: setup de app, middlewares, caché, paginación, hashing de IP, logging,
  feedback, detección semántica, planificación de tsquery, y **todos** los grupos de
  endpoints (raw, leyes, buscar/leyes, buscar/articulos, sentencias, buscar/sentencias,
  feedback, eventos).

La estructura general de `src/` (módulos por etapa del pipeline) está sana. El problema
está concentrado en `server.ts`. `migrations.ts` (532 líneas) es el segundo monolito pero
queda **fuera de alcance** de este refactor (se puede partir después, aparte).

## 2. Restricción transversal: divergir de entorno-ia

`../entorno-ia/ESTRUCTURA-propuesta.md` es la arquitectura del **proyecto del cliente (la
competencia)**, redactada explícitamente como divergencia de Uruleyes ("cada diferencia
estructural es evidencia visible de obra independiente"). Su esquema: monorepo pnpm
`packages/` (contratos Zod, normativa con `indice/` vs `consulta/`, casos, expedientes,
nucleo, api con `rutas/`/`servicios/`/`middleware/` estilo MVC), migraciones por paquete.

**Nuestra estructura debe ser lo más distinta posible de ese esquema, SIN sacrificar que
sea eficiente, entendible y ordenada.** Por eso: NADA de `routes/`/`servicios/`/`contratos/`/
`packages/`, ni vocabulario MVC (controller/service/repository). Conservar como
diferenciadores propios: `src/` plano un-solo-paquete, scraper y normalizador separados
(ellos los agrupan), sin capa de contratos Zod, CLI único (`index.ts`), DB compartida,
embedding de consulta co-ubicado.

## 3. Arquitectura elegida: Vertical Slices + Núcleo funcional / Cáscara imperativa

Dos patrones combinados (ambos con nombre propio: *vertical slice architecture* +
*functional core, imperative shell*):

- **Cortes verticales por recurso**: un archivo por endpoint-group (leyes, articulos,
  sentencias, raw, feedback, eventos), que va de la ruta hasta el SQL dentro del mismo
  slice. NO hay capas horizontales compartidas.
- **Núcleo puro** (`*-core.ts`, no importa `db.ts`): funciones que reciben datos y
  devuelven `{ sql, params }` o dan forma a respuestas. Testeables sin DB ni Express.
- **Cáscara** (el handler async): lee params, ejecuta `pool.query(spec)`, `res.json`.
  Cero lógica de negocio.
- Solo se separa núcleo/cáscara **donde la lógica lo justifica** (los 3 endpoints de
  búsqueda); el resto queda en un handler fino.
- Lo que YA es núcleo compartido (`busqueda.ts`, `ranking.ts`, `articulos-matching.ts`)
  **se queda compartido**, no se duplica. `admin.ts` (ya es `express.Router`) es el molde.

### Antes → después (ejemplo)

```ts
// HOY: todo enredado en un closure de 500 líneas
function crearHandlerBuscarLeyes() {
  return async (req, res) => {
    function construirWhereBase(...) { /* arma SQL */ }
    async function contarPorTipo(...) { const r = await pool.query(sql); ... }
    // ...500 líneas mezclando armado + pool.query + res.json
  };
}

// PROPUESTA: núcleo puro + cáscara fina
// buscar-leyes-core.ts  (PURO, unit-testeable sin DB)
export function planificarBusquedaLeyes(interp, tipo, page): PlanBusqueda { ... }
export function construirWhereLeyes(plan): { sql; params } { ... }
export function construirConteoPorTipo(plan): { sql; params } { ... }
export function armarRespuestaLeyes(filas, meta): RespuestaLeyes { ... }

// buscar-leyes.ts  (CÁSCARA: solo I/O)
routerBuscarLeyes.get("/leyes", async (req, res) => {
  const plan   = planificarBusquedaLeyes(interp, tipo, page);
  const filas  = await pool.query(construirWhereLeyes(plan));
  const conteo = await pool.query(construirConteoPorTipo(plan));
  res.json(armarRespuestaLeyes(filas.rows, { conteo, plan }));
});
```

### Por qué ese patrón y no otro

Los bugs históricos de Uruleyes están en el **armado de queries** (decreto "324/007",
conteos semánticos =0, "14.157" con puntos, fallback sin comillas). Hacer puro y testeable
ese armado ataca justo donde rompe.

- **Por capas (controllers/services/repos):** el "service" igual ejecuta el query adentro
  → no da la frontera pura donde importa. Y es la forma de entorno-ia → converge. Descartado.
- **Hexagonal / Zod-ports:** over-engineering para un solo Postgres read-mostly; y el
  `contratos/` Zod es la costura hexagonal de entorno-ia → converge. Descartado.
- **CQRS:** somos ~95% lecturas. Bajo payoff. Descartado.
- **Pipeline puro:** es el caso particular que usamos DENTRO del núcleo de búsqueda
  (`interpretar → planificar → ejecutar → fusionar → serializar`), no un competidor.

### Beneficios, en criollo

Hoy cada endpoint hace todo mezclado en una función gigante: lee el pedido, arma el SQL, lo
ejecuta y devuelve la respuesta. Separamos dos trabajos que están pegados: **(1) pensar la
consulta** (armar el string y sus parámetros — lógica pura, no toca la DB) y **(2) ejecutar**
(mandarlo a Postgres y devolver). Analogía: hoy un cocinero decide la receta, compra, cocina
y sirve en la misma olla; lo partimos en **la receta escrita** (la revisás sin cocinar) y
**el cocinero** (la sigue). Mismo plato, misma velocidad.

1. **Testeás la parte que rompe, sin levantar nada.** Los bugs de arriba fueron todos de
   *cómo se arma la consulta*. Si eso es una función pura que no toca la DB, la probás en un
   segundo: entrada → ¿SQL correcto? Hoy hace falta Postgres entero para probarlo.
2. **Cero costo de velocidad.** Mismo SQL, mismo `pool.query`, mismos round-trips. Solo
   cambia *quién autoría* el string.
3. **Funciones cortas.** El handler pasa de 500 líneas revueltas a ~15 que se leen como
   pipeline.
4. **Localidad.** Tocar un endpoint = editar un slice; no hay riesgo de romper otro de rebote.
5. **Continuidad.** `ranking.ts` y `busqueda.ts` ya son núcleo puro con tests: esto termina
   de aplicar un estilo que ya existe a medias, no trae un paradigma nuevo.

**Costo honesto:** requiere disciplina (los builders devuelven spec, nunca ejecutan) — se
enforcea con la regla ESLint (ver §4), no con la memoria del que programa.

## 4. Base de datos: `pg` a mano, sin ORM

- Se usa `pg` pelado con SQL a mano **parametrizado** (`$1,$2`). NO se adopta ORM.
- **Auditoría de seguridad (2026-07-24, hecha):** todas las interpolaciones en SQL son
  huecos `$${params.length}`, enums de función whitelisted
  (`FnTsquery = "to_tsquery" | "websearch_to_tsquery"`), o constantes/números
  (`LIMIT ${limite}` con `limite:number`, `ORDER BY ${orden}` entre dos strings fijos).
  **Ningún valor de usuario llega al parser de SQL como texto** → seguro contra inyección.
  Un ORM usaría el mismo mecanismo de parámetros por debajo: no daría más seguridad.
- Por qué no ORM: las queries FTS (`to_tsquery`/`ts_rank`/`ts_headline`) + pgvector (coseno
  `<=>`) + RRF + `tsvector` con pesos se escriben crudas igual; el ORM solo embellecería el
  CRUD trivial y dejaría dos estilos conviviendo.
- **Refuerzos que se agregan:** (a) helper interno chico para armar `WHERE`/numerar `$n`;
  (b) **regla ESLint** que prohíbe interpolar en SQL salvo patrones seguros (el linter
  enforcea, no la disciplina); (c) superficie de auditoría chica (todo el SQL en pocos
  `*-core.ts`); (d) `/security-review` sobre el diff de cada etapa.

### ORMs evaluados (y por qué se descartaron)

| Opción | Qué es | Veredicto |
|---|---|---|
| **Drizzle** | ORM liviano, type-safe, esquema en TS, permite SQL crudo | Descartado como estructura primaria. Único beneficio real acá: chequeo de columnas en compilación. No toca las queries de búsqueda (se escriben crudas igual) → embellecería solo el 20% fácil y dejaría dos estilos. |
| **Kysely** | Query builder type-safe (no ORM), mezcla SQL crudo | Igual que Drizzle: no expresa bien FTS/pgvector/RRF. |
| **Slonik** | Tagged-template SQL, composición segura (no ORM) | Resuelve el armado seguro, pero es una dependencia para algo que cubrimos con el helper interno + ESLint. |
| **Prisma** | ORM pesado, motor propio, migraciones | Descartado: no es liviano; para FTS/pgvector obliga a `$queryRaw` igual. |

Conclusión: **un ORM no da más seguridad** (usa el mismo binding de parámetros de `pg` por
debajo) y **no mejora la parte difícil** (que se escribe cruda con o sin ORM). El único plus
—chequeo de columnas en compilación— no justifica la dependencia, la migración de ~100
queries afinadas (riesgo de perder rendimiento) ni el doble estilo.

### Evidencia de la auditoría de seguridad (2026-07-24)

Se revisaron **todas** las interpolaciones dentro de strings SQL en `src/`. Clasificación:

| Patrón | Ejemplos (archivo:línea) | ¿Riesgo? |
|---|---|---|
| `$${params.length}` (hueco `$n`, valor va a `params`) | `admin.ts:98,108,128,167`; `articulos-matching.ts:55,62,86`; `server.ts:900,925` | Seguro |
| `${fn}('spanish_unaccent', $1)` — `fn` whitelisted | `articulos-matching.ts:105,127` — `FnTsquery = "to_tsquery" \| "websearch_to_tsquery"` (elegido por `planificarTsquery`, no viene del usuario; el texto va en `$1`) | Seguro |
| `LIMIT ${limite}` — `limite:number` | `articulos-matching.ts:112,158`; `embeddings.ts:209,277` y `normalizar.ts:257` (con `Math.floor`) | Seguro |
| `ORDER BY ${orden}` — `orden` es constante | `server.ts:914,924` — ternario entre `"rank DESC, l.numero_ley DESC"` y `"l.numero_ley DESC"` | Seguro |
| `WHERE ${where.join(" AND ")}` — fragmentos armados por el código | `admin.ts:159,194`; `articulos-matching.ts:110,132` — cada fragmento usa `$n` para valores | Seguro |

**Resultado: el código de hoy está limpio.** Ningún valor de usuario llega al parser de SQL
como texto. La regla ESLint de §4 sirve para que **siga** así en el futuro.

## 5. Convenciones acordadas

1. **Tipos TS de respuesta por slice** (`RespuestaBusquedaLeyes`, etc.), co-ubicados. Sin
   paquete de contratos, sin Zod (diverge de entorno-ia).
2. **Snapshots / characterization tests** de los endpoints de búsqueda ANTES de tocarlos;
   exigir respuesta idéntica post-refactor (garantía de "misma funcionalidad").
3. Helper `enviarError(res, code, msg)` para no repetir `res.status(...).json({error})`.
4. `src/` sigue **plano**, nombres en **español**, estilo `admin.ts`/`ranking.ts`.
5. Un archivo por recurso; separar núcleo/cáscara solo donde la lógica lo justifica
   (búsqueda). No fragmentar en archivos diminutos.

## 6. Etapas (con OK del usuario en cada una)

Etapas 1/2/5 son mecánicas → **subagente Sonnet**. En 3/4, Opus diseña primero las firmas
de las funciones-núcleo, después la extracción mecánica va a Sonnet.

| Etapa | Qué hace | Nuevos archivos | Riesgo |
|---|---|---|---|
| **1. Fundaciones** | Helpers compartidos → módulo + helper de WHERE + regla ESLint | `server-comun.ts`, `sql-where.ts`, regla en `eslint.config` | Bajo |
| **2. Routers simples** | Endpoints self-contained → routers hermanos + tipos de respuesta | `raw.ts`, `leyes.ts`, `sentencias.ts`, `feedback.ts`, router en `eventos.ts` | Bajo |
| **3. Núcleo búsqueda/leyes** | Snapshots primero → `crearHandlerBuscarLeyes` a núcleo puro + cáscara + tests | `buscar-leyes.ts`, `buscar-leyes-core.ts` | Alto |
| **4. Búsqueda articulos+sentencias** | Idem + router agregador `/api/buscar` | `buscar-articulos(-core).ts`, `buscar-sentencias(-core).ts`, `buscar.ts` | Medio-alto |
| **5. server.ts final** | Queda solo bootstrap + montaje de routers (~200 líneas) | — | Bajo |

### Detalle de la Etapa 1 (próximo paso)

**a) `src/server-comun.ts`** (nuevo): mover tal cual desde `server.ts`, exportar, y que
`server.ts` los importe:
- `intEnv`, `parsePaginacion` (+ `MAX_PAGE_SIZE`/`DEFAULT_PAGE_SIZE`)
- caché de ley: `CACHE_LEY_*`, `cacheLey`, `leyCacheGet`/`leyCacheSet`, `servirLeyCacheada`
- `ipReal`, `hashIp` (ya exportada), `registrarBusqueda`, `registrarEvento`
- `parseQ`, `parseTipo`

**b) `src/sql-where.ts`** (nuevo): helper interno para armar `WHERE` numerando `$n` de forma
segura (recoge el patrón repetido en `admin.ts`/`articulos-matching.ts`). Puro, con unit
tests. NO se reescriben las queries existentes todavía — solo se crea; se adopta después.

**c) Regla ESLint** en el flat config: prohibir interpolación de template-literal dentro de
strings SQL salvo patrones seguros (`$${...}` y constantes). Verificar que no dispare falsos
positivos sobre el código actual (ya auditado limpio).

**d) Tests:** unit tests de `sql-where.ts`. El resto es mudanza pura → lo cubren los tests
de integración existentes.

**Verificación al cerrar:** `npm run typecheck && npm run lint && npm run test:int:efimero`
+ `/security-review` sobre el diff.

## Anexo A — Inventario de `src/` (líneas por archivo)

`server.ts` es el 22% del total. Todo lo demás está en tamaños razonables; el segundo
monolito (`migrations.ts`) queda fuera de alcance.

```
2100  server.ts          ← EL OBJETIVO          204  middleware.ts
 548  admin.ts (Router)                          194  normalizar-core.ts
 537  resumenes.ts                               190  normalizar-sentencias.ts
 532  migrations.ts  (fuera de alcance)          187  embeddings-sentencias.ts
 510  busqueda.ts    (núcleo puro ✓)             179  backfill.ts
 477  sentencias-bjn.ts                          171  index.ts
 419  normalizar.ts                              165  textos-originales.ts
 348  leyes-historicas.ts                        163  diario.ts
 322  embeddings.ts                              142  textos.ts
 282  decretos.ts                                126  reporte-sentencias.ts
 278  bjn-parser.ts                              123  chunking.ts
 248  articulos-matching.ts (núcleo SQL ✓)       121  ranking.ts  (núcleo puro ✓)
 206  sentencias-core.ts                         102  eventos.ts
                                                  ...  (utils, constitucion, db, mailer, etc.)
```
Total `src/`: 9454 líneas. Único subdirectorio: `__tests__/`.

## Anexo B — Mapa de `server.ts` (qué vive dónde, con líneas)

Guía para las Etapas 1, 2 y 5. Líneas aproximadas (verificar antes de mover).

**Setup / middleware global (queda en `server.ts` final):**
- 37-63 app, cors, `trust proxy`, `crearVerificadorSecretCliente`, `express.json`
- 129-132 instancias y montaje de middlewares de `/api/buscar` (rate limit, cache, back-pressure)
- 272 `app.use("/api/admin", routerAdmin)`
- 2032 error handler global · 2043 `crearApp` · 2064 `precalentar` · 2079 `iniciarServidor`

**→ Etapa 1 · a `server-comun.ts`:** `intEnv` (69), `leyCacheGet`/`leyCacheSet` (86/94),
`servirLeyCacheada` (144), `parsePaginacion` (155), `ipReal` (174), `hashIp` (181),
`registrarBusqueda` (191), `registrarEvento` (216), `parseQ` (424), `parseTipo` (441)
(+ constantes `CACHE_LEY_*`, `MAX_PAGE_SIZE`, `DEFAULT_PAGE_SIZE`).

**→ Etapa 2 · a routers hermanos:**
- `raw.ts`: `/api/raw/parlamento-leyes-promulgadas` (279), `/api/raw/impo-textos-leyes` (310), `/api/raw/impo-textos-leyes/:fuenteId` (341)
- `leyes.ts`: `/api/leyes` (361), `/api/leyes/:fuenteId` (394)
- `sentencias.ts`: `filtrosSentencias` (1556), `/api/sentencias` (1588), `/api/sentencias/:fuenteId` (1637), `/api/leyes/:fuenteId/sentencias` (1857)
- `feedback.ts`: `POST /api/feedback` (1918) + `buscarFactoresAprobados` (531, compartido con búsqueda)
- `eventos.ts` (ya existe): `/health` (239) y `POST /api/eventos` (257)

**→ Etapas 3-4 · núcleo/cáscara de búsqueda:**
- Compartido: `reescribirComoOr` (458), `haySemantica` (572), `planificarTsquery` (627), `metaBusqueda` (646)
- `buscar-leyes.ts`: `crearHandlerBuscarLeyes` (696-1196), montado en `/api/buscar/leyes` (1196)
- `buscar-articulos.ts`: `crearHandlerBuscarArticulos` (1229-1533), montado en `/api/buscar/articulos` (1533)
- `buscar-sentencias.ts`: `crearHandlerBuscarSentencias` (1685-1830), montado en `/api/buscar/sentencias` (1830)

## Anexo C — Los 16 closures a extraer (Etapas 3-4)

Éstas son las funciones anidadas dentro de los handlers grandes que hoy hacen imposible el
test unitario. Pasan a ser funciones de módulo con firma explícita (Opus las diseña primero).

**Dentro de `crearHandlerBuscarLeyes` (696-1196) — 10 closures:**
`obtenerVecConsultaLeyes` (~714), `construirFiltrosBase` (~738), `construirWhereBase` (~802),
`contarPorTipo` (~829), `contarUnTipo` (~854), `ejecutar` (~871), `recontarTipoEscopado`
(~967), `contarArticulosConstitucion` (~1016), `obtenerVec` (~1039), `nivel` (~1044).

**Dentro de `crearHandlerBuscarArticulos` (1229-1533) — 6 closures:**
`filtros` (~1248), `detalles` (~1256), `obtenerVecConsulta` (~1347), `idsDerogados` (~1359),
`buscarPromovidos` (~1379), `computarResultados` (~1406).

Los constructores de SQL (`construirFiltrosBase`, `construirWhereBase`, `contarPorTipo`,
`filtros`, `detalles`) son los que van a `*-core.ts` como funciones puras que devuelven
`{ sql, params }` y reciben tests unitarios. Los que hacen I/O (`ejecutar`, `nivel`,
`idsDerogados`, `computarResultados`) quedan en la cáscara.

## 7. Ramas en espera y su interacción con el refactor

> Relevado el 2026-08-01. **Este refactor reescribe `server.ts` entero**, así que toda rama
> que lo toque va a conflictuar de forma brutal si se mergea DESPUÉS. Regla: **primero se
> vacía la cola de ramas que tocan `server.ts`, después arranca la Etapa 1.**

Diff contra `main` de cada rama sin mergear:

| Rama | Toca `server.ts` | Tamaño total | Cuándo mergear |
|---|---|---|---|
| `feat/n4-semantica-leyes` | **338+/332−** | 21 files, 1852+ | **ANTES del refactor** (es el bloqueante real) |
| `feat/n4-eval-golden` | 74+/11− | 15 files, 1008+ | Antes (base de la anterior) |
| `feat/alias-leyes` | 74+/11− | 10 files, 516+ | Antes |
| `feat/busqueda-interna-admin` | 72+/11− | 5 files, 297+ | Antes |
| `fix/deploy-resiliente` | 3+/0− | 5 files, 124+ | Antes (trivial) |
| `fix/conteos-semanticos-leyes` | 2+/0− | 6 files, 159+ | Antes (trivial) |
| `feat/anexos-reglamento` | **0** (ver nota) | pipeline de ingesta | **Ortogonal — cualquier momento** |
| `feat/alerta-log-busquedas-mail` | 0 | 2 files, 63+ | Ortogonal |
| `docs/documentacion-completa` | 0 | 8 files, 672+ | Ortogonal |
| `build/migracion-pnpm` | 0 | 10 files, ±5900 | Ortogonal, pero toca lockfiles: mergear sola |

**`feat/n4-semantica-leyes` es el conflicto grande.** Reescribió 585 líneas de `server.ts`
(ranking híbrido FTS+semántica, Track B) e introdujo `leyes-matching.ts`. Si el refactor
arranca antes de que N4 esté en `main`, hay que rehacer ese trabajo a mano sobre la nueva
estructura de slices. **Mergear N4 primero no es una preferencia, es la única secuencia sana.**

### Nota sobre `feat/anexos-reglamento`

En el listado de ramas figura con el mismo diff que N4 **porque se creó a partir de
`feat/n4-semantica-leyes`** y todavía arrastra sus 2 commits; sus cambios propios están sin
commitear. Los archivos que toca de verdad son:

```
Scrapper/src/normalizar-core.ts        Scrapper/src/textos-originales.ts
Scrapper/src/normalizar.ts             Scrapper/src/__tests__/normalizar.test.ts
Scrapper/scripts/embeddings-anexos.ts  (nuevo)
```

**Cero solapamiento con los archivos de N4**, y verificado que los 4 son idénticos en `main`
→ **rebasa a `main` sin conflictos**. Como no toca `server.ts`, es indiferente al refactor:
puede entrar antes, después o en el medio. Ver §8.

## 8. Trabajo pendiente fuera del refactor

### 8.1 Anexos de reglamentos y códigos (`feat/anexos-reglamento`) — hecho en local, sin mergear

**Qué arregla.** 76 normas vigentes tenían como texto sólo `Artículo 1\n(*)` (14 caracteres):
IMPO publica su articulado en un **documento anexo aparte** y el pipeline no lo seguía.
Entre ellas estaban **los 9 códigos** (Niñez y Adolescencia, General del Proceso, Proceso
Penal, Aduanero, Aguas, Minería, Aeronáutico, Contencioso Administrativo) y el Reglamento de
Seguridad e Higiene Ocupacional (decreto 406/988).

**Causa raíz — dos bugs distintos:**

1. La maquinaria de seguir links de artículos `(*)` ya existía, pero sólo aceptaba bases cuyo
   path contuviera `originales` (`normalizar-core.ts:89` y la regex de `textos-originales.ts:63`).
   Los anexos viven en una familia entera de bases (`decretos-reglamento`, `codigo-*`,
   `decretos-ley`, `leyes-internacional`, …). **Fix:** detectar el anexo por la **etiqueta del
   ancla** (`Texto` / `Texto del Código`), no por el path — filtrar por path obligaría a
   enumerar las bases y además colaría los links de "Derogada/o por", que apuntan a
   `/bases/leyes/…`.
2. **Hay dos formatos de anexo.** Los códigos vienen en formato de ficha estándar de IMPO
   (`<a name>` + `<h4>`), y el parser plano escrito para el decreto 406 devolvía **0 artículos**
   y los descartaba **en silencio**. **Fix:** probar `parsearHtmlImpo` primero y caer al plano.

**Resultado (validado en la copia local `uruleyes_dev`):** normas vacías **76 → 3**;
**+5.170 artículos**, **+3,05 M de caracteres**; 4.999 embeddings generados. Cero regresión en
el golden set (3/6 antes y después, mismo código sobre ambas bases).

**Gotcha de diseño detectado:** el `else` self-healing de `rellenarTextosOriginales` hace que
un parser que falla se vea **idéntico** a un documento que todavía no se descargó. Por eso el
bug 2 pasó desapercibido tras arreglar el 1. Convendría loguear la diferencia.

**Pendiente:** commitear, rebasar sobre `main`, y migrar los datos a producción (script
transaccional, NO `pg_dump`: `leyes_articulos.id` es SERIAL y **2.345 de los 4.999 ids
colisionan** con los de prod, y el `UNIQUE (fuente_id, ordinal)` choca con las filas `(*)`
que prod ya tiene → hay que borrar las viejas e insertar sin `id`). El `tsv` es
`GENERATED ALWAYS` en ambas tablas: se recalcula solo. `leyes.embedding` deriva de
`título + resumen`, **no** de `texto_completo` → no queda obsoleto.

### 8.2 Ajustes de vocabulario (panel, sin deploy)

- Sinónimo `uniforme → ropa de trabajo`: el decreto 406/988 usa "ropa de trabajo"; buscar
  "uniformes" matchea sólo "iluminación uniforme" / "carga uniforme". Cargar **junto con** la
  migración de datos, no antes (hoy no tendría a qué apuntar).
- Alias de códigos (`código de la niñez` → 17823, `código general del proceso` → 15982, …):
  problema **pre-existente**, los códigos no rankean para su propio nombre — salen primero las
  leyes que los modifican. Se arregla con el mecanismo de alias que ya está en producción,
  igual que `luc` → 19889.

## 9. Estado

_Última actualización: 2026-08-25._

- [x] Arquitectura y convenciones acordadas (2026-07-24).
- [x] Auditoría de seguridad del SQL actual: limpio.
- [x] Memoria guardada: `refactor-server-ts-routers-planos`.
- [x] Relevamiento de ramas en espera y su choque con el refactor (2026-08-01, §7).
- [x] **Cola de ramas que tocan `server.ts` vaciada**: `feat/n4-semantica-leyes`,
      `feat/alias-codigos`, `feat/derogacion-articulos`, `feat/anexos-codigos`,
      `feat/anexos-tratados`, `fix/anexos-reglamento` y `fix/fragmento-articulo` están todas
      en `main`. Quedan sin mergear solo las ortogonales (`build/migracion-pnpm`,
      `docs/documentacion-completa`, `feat/alerta-log-busquedas-mail`).
- [x] **Etapas 1 a 5**, todas en `refactor/etapa-1-fundaciones` (el nombre de la rama quedó
      viejo: terminó llevando el refactor completo):
      `28dd8f9` fundaciones · `7b04946` routers simples · `370bf44` núcleo de leyes ·
      `6ac0b90` artículos + sentencias + router agregador.
- [x] **Reestructura de carpetas** (fuera del plan original, `34e9797`…`13afdda`): se fundió
      `Scrapper/` con la raíz del repo, se unificaron `docs/` y los dos `CLAUDE.md`, y `src/`
      quedó partido en `api/`, `ingesta/` y `comun/`.
- [x] Code review de la rama (2026-08-14, `docs/CODE-REVIEW-rama-refactor-2026-08-14.md`).
- [x] Rama al día con `main` (2026-08-25): entró el fix del User-Agent de parlamento (PR #40).
      `./test-all.sh --int` en verde: 603 unit, 268 integración.

Pendiente:

- [ ] **Hallazgo 🟠 del code review**: la norma promovida por alias pierde su fragmento
      "nombrada por título" (`src/api/buscar/leyes.ts`), defecto introducido en el port del
      fragmento (`dfc4102`). Ver el detalle en el doc del review.
- [ ] Abrir el PR de la rama contra `main`.
- [ ] `feat/anexos-reglamento` (§8.1): commit + rebase a `main` + migración de datos a prod.
      **Esperando** a que termine el backfill `--embeddings-sentencias` (el deploy hace
      `git pull` sobre el árbol desde el que corre, y el `docker compose build` con el swap
      al 100% arriesga repetir el OOM anterior).
