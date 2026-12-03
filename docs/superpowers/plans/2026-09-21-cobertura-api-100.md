# Cobertura: API al 100% + piso en CI + smoke de la ingesta — Plan de implementación

> **Para agentes:** SUB-SKILL REQUERIDO: superpowers:subagent-driven-development (recomendado) o
> superpowers:executing-plans. Los pasos usan checkboxes (`- [ ]`).

**Objetivo:** llevar `src/api/**` al 100% de líneas y ramas (hoy 85,4% en `api/` y 97,0% en
`api/buscar/`), medir la cobertura combinada unit+integración con un comando del repo, y hacer que
el `pre-push` falle si baja. Además, un smoke test que ejecute la ingesta de verdad (hoy nunca se corrió
con la estructura nueva).

**Arquitectura:** los tests nuevos siguen los patrones que ya existen: integración con supertest
contra Postgres efímero (`api.int.test.ts`), perillas en archivo aparte, y mocks de
`../comun/embeddings/pool`. Las ramas de degradación (`catch` que hacen `console.warn` o
responden 500) se cubren inyectando fallas con `vi.spyOn(pool, "query").mockRejectedValueOnce(...)`.
No se toca lógica de producción, salvo exportar `precalentar`, mover el arranque a `arrancar()` +
`src/api/main.ts` y hacer configurables por env tres topes de cache (mismo default).

**Stack:** vitest 3.2.7, `@vitest/coverage-v8` 3.2.7 (nuevo, devDependency), `istanbul-lib-coverage`,
supertest. El CI de GitHub no se toca.

**Base medida (2026-09-21, commit `02ad1fc`):** combinado 63,8% líneas / 86,1% ramas. 260 líneas
sin cubrir en `src/api/` (el detalle por rango está en cada task).

## Decisiones tomadas (2026-09-21)

1. **Nada se excluye de la medición** (sin `v8 ignore`). El bloque `if (require.main === module)`
   de `server.ts` no se puede ejecutar dentro de vitest, así que se saca: la lógica de arranque
   pasa a `export function arrancar()` en `server.ts` (testeable en proceso, incluido el `catch`
   con `process.exit(1)`), y el entry point pasa a ser `src/api/main.ts`, que solo llama a
   `arrancar()` sin condicionales. `Dockerfile` y el script `serve` apuntan a `main.ts`.
   (Se descartó medir la cobertura de un proceso hijo con `NODE_V8_COVERAGE`: probado, con el
   código transpilado por `tsx` la conversión a istanbul pierde los rangos no ejecutados y marca
   todo como cubierto.)
2. **El CI no cambia.** El piso de cobertura se aplica en el hook `pre-push` local, que ya corre la
   integración: `./test-all.sh --int` pasa a `./test-all.sh --int --cobertura`.
3. **Pisos:** `src/api/**` 100% de líneas y ramas; el resto, lo medido hoy redondeado para abajo
   (tabla `PISOS` de la task 1).

## Restricciones globales

- Rama: crear `test/cobertura-api` desde `refactor/etapa-1-fundaciones`. NO pushear (lo hace Mauro).
- Cero cambio de comportamiento en producción. Si un test destapa un bug, se PARA y se reporta;
  no se arregla dentro de este plan.
- Tests de integración nuevos en archivos nuevos `src/__tests__/api.*.int.test.ts`, rango de
  `numero_ley` 77xxx (no chocar con 50xxx/70xxx/78xxx/79xxx de otros archivos).
- Imports dinámicos con extensión `.js` (si no, TS2835 en typecheck).
- Regla de pureza del suite unit: nada nuevo en `*.test.ts` (unit) puede importar `db.ts` sin mockearlo.
- Nombres, comentarios y commits en español, mismo estilo de JSDoc que los tests existentes.
- Cada task cierra con `./test-all.sh --int` verde (desde la task 1, `./test-all.sh --int --cobertura`) y un commit firmado.

## Patrones compartidos (se usan en varias tasks)

**Inyección de falla en una query puntual** (identificada por un fragmento del SQL, así no se
rompen las otras queries del mismo request):

```ts
function fallarQuery(fragmentoSql: string) {
  const original = pool.query.bind(pool);
  return vi.spyOn(pool, "query").mockImplementation(((sql: unknown, ...resto: unknown[]) => {
    const texto = typeof sql === "string" ? sql : (sql as { text?: string })?.text ?? "";
    if (texto.includes(fragmentoSql)) return Promise.reject(new Error("falla simulada"));
    return (original as (...a: unknown[]) => unknown)(sql, ...resto);
  }) as typeof pool.query);
}
// uso: const espia = fallarQuery("FROM destacados"); try { ... } finally { espia.mockRestore(); }
```

**Silenciar y verificar el warning** (para confirmar que se pasó por el `catch`, no por otro lado):

```ts
const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
// ... request ...
expect(warn.mock.calls.some(([m]) => String(m).includes("Destacado omitido"))).toBe(true);
warn.mockRestore();
```

---

### Task 1: Medición reproducible (`npm run test:cobertura`)

Va primero porque todas las demás tasks verifican con este comando.

**Archivos:**
- Modificar: `package.json` (devDependencies + script)
- Crear: `scripts/cobertura.sh`, `scripts/cobertura-combinar.mjs`
- Modificar: `.gitignore` (agregar `coverage/`)
- Modificar: `test-all.sh` (flag `--cobertura`) y `.githooks/pre-push` (usarlo)

**Interfaces:**
- Produce: `npm run test:cobertura` → corre unit + integración con v8, combina los dos JSON en
  `coverage/combinado/coverage-final.json`, imprime tabla por carpeta y sale con código 1 si alguna
  carpeta queda debajo de su piso. Los pisos viven en `scripts/cobertura-combinar.mjs` (constante
  `PISOS`).

- [ ] **Paso 1:** instalar dependencias:
  `npm i -D @vitest/coverage-v8@3.2.7 istanbul-lib-coverage`
- [ ] **Paso 2:** crear `scripts/cobertura.sh`:

```bash
#!/usr/bin/env bash
# Cobertura COMBINADA unit + integración (v8). Los dos suites cubren cosas
# distintas (unit: núcleos puros; integración: cáscaras contra Postgres), así
# que cualquiera de los dos por separado subestima: medido 2026-09-21, unit
# 35,6% e integración 49,1% dan 63,8% combinados.
set -euo pipefail
cd "$(dirname "$0")/.."
rm -rf coverage
C=(--coverage.enabled --coverage.provider=v8 "--coverage.include=src/**"
   "--coverage.exclude=src/__tests__/**" --coverage.all --coverage.reporter=json)
npx vitest run "${C[@]}" --coverage.reportsDirectory=coverage/unit
if [ -n "${TEST_DATABASE_URL:-}" ]; then
  npx vitest run --config vitest.int.config.ts "${C[@]}" --coverage.reportsDirectory=coverage/int
else
  bash scripts/con-pg-efimero.sh npx vitest run --config vitest.int.config.ts "${C[@]}" --coverage.reportsDirectory=coverage/int
fi
node scripts/cobertura-combinar.mjs
```

  Ojo: los flags `--coverage.*` van directo a `npx vitest`; si pasan por `npm run … --`, npm los
  rechaza con `EUNKNOWNCONFIG`.

- [ ] **Paso 3:** crear `scripts/cobertura-combinar.mjs`:

```js
// Combina coverage/unit y coverage/int, imprime la tabla por carpeta y
// falla si alguna carpeta queda debajo de su piso (PISOS, en % de líneas y
// ramas). Los pisos de lo que no es API son lo medido el 2026-09-21
// redondeado hacia abajo: evitan que baje, no obligan a subir.
import { createRequire } from "node:module";
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
const require = createRequire(import.meta.url);
const lib = require("istanbul-lib-coverage");

const PISOS = {
  "src/api/buscar": { lineas: 100, ramas: 100 },
  "src/api": { lineas: 100, ramas: 100 },
  "src/comun/embeddings": { lineas: 64, ramas: 0 },
  "src/comun": { lineas: 74, ramas: 0 },
  "src/eval": { lineas: 60, ramas: 0 },
  "src/ingesta/sentencias": { lineas: 35, ramas: 0 },
  "src/ingesta": { lineas: 39, ramas: 0 },
};

const mapa = lib.createCoverageMap({});
for (const d of ["unit", "int"]) {
  mapa.merge(JSON.parse(readFileSync(`coverage/${d}/coverage-final.json`, "utf8")));
}
mkdirSync("coverage/combinado", { recursive: true });
writeFileSync("coverage/combinado/coverage-final.json", JSON.stringify(mapa.toJSON()));

const raiz = process.cwd() + "/";
// Carpeta más específica de PISOS que contiene al archivo.
const carpetaDe = rel =>
  Object.keys(PISOS).sort((a, b) => b.length - a.length).find(c => rel.startsWith(c + "/"));

const acumulado = {};
for (const f of mapa.files()) {
  const c = carpetaDe(f.replace(raiz, ""));
  if (!c) continue;
  const s = mapa.fileCoverageFor(f).toSummary().data;
  acumulado[c] ??= { lc: 0, lt: 0, rc: 0, rt: 0 };
  acumulado[c].lc += s.lines.covered; acumulado[c].lt += s.lines.total;
  acumulado[c].rc += s.branches.covered; acumulado[c].rt += s.branches.total;
}

const pct = (c, t) => (t === 0 ? 100 : (100 * c) / t);
let falla = false;
for (const [c, a] of Object.entries(acumulado).sort()) {
  const l = pct(a.lc, a.lt), r = pct(a.rc, a.rt);
  const ok = l >= PISOS[c].lineas && r >= PISOS[c].ramas;
  if (!ok) falla = true;
  console.log(`${ok ? "✓" : "✗"} ${c.padEnd(26)} líneas ${l.toFixed(1).padStart(5)}% (piso ${PISOS[c].lineas})` +
    `  ramas ${r.toFixed(1).padStart(5)}% (piso ${PISOS[c].ramas})`);
}
const t = mapa.getCoverageSummary().data;
console.log(`\nTOTAL: líneas ${t.lines.pct}% · ramas ${t.branches.pct}% · funciones ${t.functions.pct}%`);
process.exit(falla ? 1 : 0);
```

- [ ] **Paso 4:** en `package.json`, agregar `"test:cobertura": "bash scripts/cobertura.sh"`; en
  `.gitignore`, agregar `coverage/`. En `test-all.sh`, agregar el flag `--cobertura`: cuando está,
  los pasos "unit" e "integración" se reemplazan por UN paso "cobertura" que corre
  `bash scripts/cobertura.sh` (ya ejecuta los dos suites, no se corren dos veces); typecheck y lint
  siguen igual. En `.githooks/pre-push`, cambiar `./test-all.sh --int` por
  `./test-all.sh --int --cobertura`. Documentar el flag en la cabecera de `test-all.sh` y en la
  sección de testing de `CLAUDE.md` (solo esas líneas: el `CLAUDE.md` tiene cambios de Mauro sin
  commitear, stagear con `git add -p` únicamente el hunk nuevo).
  `.gitignore`, agregar `coverage/`.
- [ ] **Paso 5:** correr `npm run test:cobertura`. **Esperado: exit 1**, con `src/api` y
  `src/api/buscar` en ✗ (85,4% / 97,0%) y el resto en ✓. Ese rojo es la línea base de las tasks 2-5.
- [ ] **Paso 6:** commit `Agrega la medición de cobertura combinada unit + integración`.

---

### Task 2: Admin — CRUD de sinónimos, listado de sugerencias y validaciones (130 líneas)

**Archivos:**
- Crear: `src/__tests__/api.admin-bordes.int.test.ts` (mismo setup que el describe
  `admin: /api/admin/alias` de `api.int.test.ts:1554`: `process.env.ADMIN_KEY` + header `X-Admin-Key`).

**Lo que hoy NO tiene ningún test (huecos funcionales, no solo bordes):**

| Rango `admin.ts` | Caso | Esperado |
|---|---|---|
| 482-486 | `GET /sinonimos` | 200, `data` ordenado por `termino` |
| 494-535 | `PUT /sinonimos/despido test` con `{ sinonimos: ["cese laboral"] }` | 200 y después la búsqueda `/api/buscar/leyes?q=despido test` muestra `"cese laboral"` en `sinonimos` (prueba la recarga en memoria) |
| 494-535 | `PUT` con término de 1 char / sin array / array de 11 / todos iguales al término | 400 en los cuatro |
| 523-535 | `DELETE /sinonimos/<existente>` → 200; `DELETE` otra vez → 404; término de 1 char → 400 | |
| 661-697 | `GET /sugerencias` sin estado, con `estado=pendiente`, con `estado=xxx` | 200 con `total`/`totalPages`; 200 filtrado; 400 |

**Validaciones sueltas (una aserción de status por fila):**

| Rango | Request | Status |
|---|---|---|
| 120-122 | `GET /busquedas?hasta=no-es-fecha` | 400 |
| 133-135 | `GET /busquedas?endpoint=articulos` | 200 (rama que agrega el filtro) |
| 138-140 | `GET /busquedas?modo=and` | 200 |
| 437-439, 760-762 | `POST /feedback/abc/aprobar`, `POST /sugerencias/0/aprobar` | 400 |
| 562-564, 621-623 | `PUT`/`DELETE /alias/x` (1 char) | 400 |
| 569-571 | `PUT /alias/foo` con `{ numeroLey: 1, fuenteId: "x" }` y con `{}` | 400 |
| 597-599 | `PUT /alias/foo` con `{ fuenteId: "  " }` | 400 |
| 602-604 | `PUT /alias/foo` con `{ fuenteId: "no-existe" }` | 404 |
| 646-648 | `POST /feedback/999999/aprobar` | 404 |
| 709-711, 870-872 | `PUT /sugerencias/%20`, `PUT /destacados/%20` | 400 |
| 730-732 | `PUT /sugerencias/foo` con `{ sugerencia: "" }` | 400 |
| 737-739 | `PUT /sugerencias/foo` con `{ sugerencia: "x", estado: "zzz" }` | 400 |
| 780-782, 804-806 | `POST /sugerencias/999999/aprobar` y `/rechazar` | 404 |
| 884-886 | `PUT /destacados/foo` con `{ fuenteId: "" }` | 400 |
| 900-901 | `PUT /destacados/foo` válido con `embeberConsulta` rechazando (ver abajo) | 200 + warning "No se pudo embeber la query del destacado" |
| 928-930 | `DELETE /destacados/ley%2019889` (normaliza a `""`) | 400 |

Para 900-901, en este archivo: `vi.mock("../comun/embeddings/pool", …)` con
`semanticaDisponible: async () => true` y `embeberConsulta: vi.fn()`; en ese test,
`embeberConsulta.mockRejectedValueOnce(new Error("modelo caído"))`.

Ciclo TDD por fila: escribir la aserción, correr el archivo
(`bash scripts/con-pg-efimero.sh npx vitest run --config vitest.int.config.ts src/__tests__/api.admin-bordes.int.test.ts`).
**Estos tests deberían pasar de entrada** (el código ya existe): lo que valida que no están vacíos
es la cobertura. Si alguno FALLA, es un bug real → parar y reportar.

- [ ] **Paso 1:** escribir el bloque de sinónimos (huecos funcionales) y correrlo.
- [ ] **Paso 2:** escribir el bloque de sugerencias y correrlo.
- [ ] **Paso 3:** escribir la tabla de validaciones con `it.each` y correrla.
- [ ] **Paso 4:** `npm run test:cobertura` → `admin.ts` al 100% de líneas (el piso global de
  `src/api` sigue en ✗ hasta la task 5).
- [ ] **Paso 5:** commit `Cubre el CRUD de sinónimos, el listado de sugerencias y las validaciones del admin`.

---

### Task 3: Búsqueda de sentencias, jurisprudencia de una norma y validaciones públicas (≈55 líneas)

**Archivos:**
- Crear: `src/__tests__/api.sentencias-bordes.int.test.ts` (sembrar 3 sentencias con fechas
  distintas + una cita a `decreto 324/007` en `sentencias_citas`, mismo esquema que
  `sentencias-api.int.test.ts`).
- Modificar: `src/__tests__/api.int.test.ts` solo si un caso encaja en un describe existente;
  si no, todo en el archivo nuevo.

| Archivo:rango | Caso | Esperado |
|---|---|---|
| `buscar/sentencias.ts:136-155` | `GET /api/buscar/sentencias?q=después de 2020` (solo filtro de fecha, sin texto) | 200, `modo: "filtros"`, orden `fecha_sentencia DESC` |
| `buscar/sentencias.ts:67-74` | `?q=despido antes de 2019` y `?q=despido después de 2020` | solo las sentencias del rango |
| `buscar/sentencias.ts:101-103` | `?q=decreto 324/007` | la sentencia que cita ese decreto |
| `leyes.ts:177-178` | `GET /api/leyes/impo-decreto-324-2007/sentencias` (sembrar esa norma con `tipo_norma=decreto`, `anio_norma=2007`) | 200 con la sentencia citante |
| `sentencias.ts:52-54` | `GET /api/sentencias?anio=abc` | 400 |
| `server-comun.ts:336-338` | `GET /api/sentencias?tipo=xxx` | 400 |
| `raw.ts:134-136` | `GET /api/raw/impo-textos-leyes/no-existe` | 404 |
| `feedback.ts:65-67` | `POST /api/feedback` con `{ q: "despido", fuenteId: "" }` | 400 |
| `feedback.ts:69-71` | `… articuloId: -3` y `articuloId: 1.5` | 400 |
| `feedback.ts:138,145` | voto con la semántica APAGADA (archivo con `semanticaDisponible: async () => false`) | 201 y la fila en `feedback_relevancia` con `q_embedding IS NULL` |
| `buscar/leyes.ts:619-621`, `buscar/articulos.ts:138-140` | `?q=` que el intérprete deja sin términos ni filtros (probar `q=ley`, `q=normas`) | 400 "sin términos ni filtros" |

**Nota sobre la última fila:** si ninguna query llega a esa rama (porque `parseQ` o el intérprete
cortan antes), la rama es inalcanzable. En ese caso NO se fuerza: se reporta con la query probada
y se decide aparte si se borra (no se ignora: decisión 1).

- [ ] **Paso 1:** sembrar y escribir los casos de `buscar/sentencias`; correr.
- [ ] **Paso 2:** jurisprudencia por decreto + validaciones públicas; correr.
- [ ] **Paso 3:** feedback sin semántica (archivo aparte si el mock choca con el de las otras
  filas: `api.feedback-sin-semantica.int.test.ts`).
- [ ] **Paso 4:** `npm run test:cobertura` y commit
  `Cubre la búsqueda de sentencias por filtros y las validaciones públicas`.

---

### Task 4: Degradación: cada `catch` que hace `console.warn` o responde 500 (≈35 líneas)

**Archivos:**
- Crear: `src/__tests__/api.degradacion.int.test.ts` (usa `fallarQuery` y el espía de
  `console.warn`/`console.error` de "Patrones compartidos").

Cada fila: un request normal con UNA query fallando. El test fija que la búsqueda **igual
responde** (degrada), salvo las que están documentadas como 500.

| Archivo:rango | Query a romper (`fallarQuery(...)`) | Request | Esperado |
|---|---|---|---|
| `buscar/leyes.ts:169-171` | `FROM leyes` dentro de `traerDestacado` (sembrar un destacado para `q`) | `/api/buscar/leyes?q=<clave del destacado>` | 200, `destacado: null`, warning "Destacado omitido" |
| `buscar/leyes.ts:289-290` | `SELECT id, fuente_id FROM leyes WHERE id = ANY` (con un feedback aprobado sembrado) | `/api/buscar/leyes?q=…` | 200, warning "mapeo a leyes" |
| `buscar/leyes.ts:328-330` | `SELECT id FROM leyes WHERE fuente_id = $1` | `?q=codigo civil` | 200, sin promoción, warning "Promoción por alias omitida" |
| `buscar/articulos.ts:274-276` | `FROM leyes_articulos WHERE id = ANY` (con feedback aprobado) | `/api/buscar/articulos?q=…` | 200, warning "mapeo a artículos" |
| `server-comun.ts:278-279` | `FROM feedback_relevancia` | `/api/buscar/leyes?q=…` | 200, warning "Boost de feedback omitido" |
| `server-comun.ts:428-429` | `embedding IS NOT NULL LIMIT 1` (resetear la cache de `haySemantica` antes; si no hay forma, este caso va en un archivo aparte con módulo fresco) | cualquier búsqueda | 200, `semantica: false` |
| `server-comun.ts:485-487` | `SELECT titulo` de `tituloDeNorma` | `?q=cgp` (alias pelado → `filtros.titulo_norma`) | 200, `filtros.titulo_norma: null` |
| `sentencias.ts:78-80` | `FROM sentencias` | `GET /api/sentencias` | 500 `{ error: "Error consultando sentencias" }` |
| `sentencias.ts:107-109` | `FROM sentencias` | `GET /api/sentencias/:id` | 500 |
| `leyes.ts:204-206` | `FROM sentencias_citas` | `GET /api/leyes/:fuenteId/sentencias` | 500 |
| `buscar/sentencias.ts:194-196` | `FROM sentencias` | `/api/buscar/sentencias?q=despido` | 500 |
| `feedback.ts:123-124` | (no es SQL) `embeberConsulta.mockRejectedValueOnce` con semántica prendida | `POST /api/feedback` válido | 201, warning "No se pudo embeber la query de feedback" |
| `server.ts:163-165` | (no es SQL) `POST /api/feedback` con body JSON malformado (`'{"q":'`, `Content-Type: application/json`) | | 500 `{ error: "Error interno" }` del error handler global. **Si da 400** (body-parser ya lo maneja), ajustar el caso a una ruta que tire, y reportarlo |

- [ ] **Paso 1:** escribir `fallarQuery` + las 4 filas de `buscar/leyes` y `articulos`; correr.
- [ ] **Paso 2:** las de `server-comun`; correr.
- [ ] **Paso 3:** los 500 de sentencias/leyes + feedback + error handler; correr.
- [ ] **Paso 4:** `npm run test:cobertura` y commit `Cubre las ramas de degradación de la API`.

---

### Task 5: Caches con tope, arranque de `server.ts` → `src/api` al 100%

**Archivos:**
- Modificar: `src/api/middleware.ts:51,90` y `src/api/server-comun.ts:54`: los tres topes pasan a
  leerse de env con el default actual (`LIMPIEZA_CADA` → `intEnv("RATE_LIMIT_LIMPIEZA_CADA", 5000)`,
  `CACHE_BUSQUEDA_MAX` → `intEnv("CACHE_BUSQUEDA_MAX", 1000)`, `CACHE_LEY_MAX` →
  `intEnv("CACHE_LEY_MAX", 2000)`). Mismo patrón que `CACHE_LEY_TTL_MS`. Cero cambio con env vacía.
  (Si `middleware.ts` no puede importar `intEnv` de `server-comun.ts` sin ciclo, usar
  `parseInt(process.env.X ?? "N", 10)` como `CACHE_LEY_TTL_MS`.)
- Modificar: `src/api/server.ts`: `export async function precalentar()`; el bloque
  `if (require.main === module) { … }` se reemplaza por

```ts
/**
 * Arranque real del API: migraciones → recarga de diccionarios → listen.
 * Vive acá (y no suelto en el entry point) para poder testearlo en proceso,
 * incluido el camino de error que termina el proceso. El entry point es
 * main.ts, que solo llama a esta función.
 */
export function arrancar(): Promise<http.Server | undefined> {
  return ejecutarMigraciones()
    .then(() => recargarSinonimosSeguro())
    .then(() => recargarAliasLeyesSeguro())
    .then(() => recargarSugerenciasSeguro())
    .then(() => iniciarServidor())
    .catch(e => {
      console.error("Error fatal corriendo migraciones:", e);
      process.exit(1);
      return undefined;
    });
}
```

  (`import type http from "node:http"`; conservar el comentario largo actual sobre por qué las
  migraciones corren al arrancar, movido a este JSDoc.)
- Crear: `src/api/main.ts`:

```ts
/**
 * Entry point del API (Dockerfile y `npm run serve`). Sin lógica ni
 * condicionales a propósito: todo lo testeable vive en `arrancar()`
 * (server.ts), y este archivo se cubre importándolo con server mockeado.
 */
import { arrancar } from "./server";

void arrancar();
```

- Modificar: `Dockerfile:24` → `CMD ["npx", "tsx", "src/api/main.ts"]`; `package.json` →
  `"serve": "tsx src/api/main.ts"`; `CLAUDE.md` (bloque "Correr localmente": `npx tsx src/api/main.ts`,
  mismo cuidado con `git add -p`).
- Crear: `src/__tests__/api.topes-cache.int.test.ts` (env `CACHE_BUSQUEDA_MAX=2`, `CACHE_LEY_MAX=2`,
  `RATE_LIMIT_LIMPIEZA_CADA=2` con `vi.hoisted`, imports dinámicos `.js`, como en
  `api.alias-fragmento.int.test.ts`).
- Crear: `src/__tests__/api.arranque.int.test.ts`.

| Rango | Caso | Esperado |
|---|---|---|
| `middleware.ts:64-67` | 3 IPs distintas (`X-Forwarded-For`) con la ventana vencida (`vi.useFakeTimers` o ventana de 1 ms vía el limitador de feedback) | la cuarta dispara el barrido sin error; el contador de la vencida se reinicia |
| `middleware.ts:137-138` | 3 búsquedas distintas con tope 2 | la primera deja de estar en cache (4ª request igual a la 1ª no trae `X-Cache: HIT`, o el header que use el middleware) |
| `server-comun.ts:69-70` | 3 `GET /api/leyes/:fuenteId` distintos con tope 2 | idem para la cache de ley |
| `server.ts:197-221` | `precalentar()` con `semanticaDisponible → false` | no llama a `precalentarConsultas` |
| | `precalentar()` con semántica ok y `estadoPool → "inactivo"` | llama a `precalentarConsultas` y hace `console.warn` "Pool de embeddings NO ACTIVO" |
| | `precalentar()` con `precalentarConsultas` rechazando | warning "Pre-calentamiento omitido", no tira |
| `server.ts` `iniciarServidor` | `iniciarServidor(0)` → `server.close()` | el callback loguea "API escuchando" (espía de `console.log`) |
| `server.ts` `arrancar` (ok) | `process.env.PORT = "0"`; `const srv = await arrancar()` → `srv.close()` | devuelve el server escuchando; `GET /health` contra `srv.address().port` da 200 |
| `server.ts` `arrancar` (error) | mockear `../comun/migrations` con `ejecutarMigraciones` rechazando; `vi.spyOn(process, "exit").mockImplementation(() => undefined as never)` | `process.exit(1)` llamado y `console.error` "Error fatal corriendo migraciones" |
| `main.ts` | archivo aparte `api.main.int.test.ts`: `vi.mock("../api/server.js", () => ({ arrancar: vi.fn(async () => undefined) }))` y `await import("../api/main.js")` | `arrancar` llamado una vez |

- [ ] **Paso 1:** hacer configurables los topes; `./test-all.sh --int` sigue verde sin tocar tests.
- [ ] **Paso 2:** tests de topes de cache; correr.
- [ ] **Paso 3:** exportar `precalentar`, extraer `arrancar()` + crear `main.ts`, cambiar
  `Dockerfile`/`serve`/`CLAUDE.md`; tests de arranque; correr. Verificar además a mano que el
  entry point nuevo levanta: `DATABASE_URL=postgresql:///uruleyes_prodlocal PORT=4100 CLIENT_SECRET= npx tsx src/api/main.ts`
  + `curl localhost:4100/health` → `{"ok":true}`; y que la imagen compila (`docker build .`, si el
  daemon está disponible — el `pre-push` también lo hace).
- [ ] **Paso 4:** `npm run test:cobertura` → **exit 0**, `src/api` y `src/api/buscar` en 100/100.
  Si queda alguna rama suelta (v8 cuenta ramas que no son líneas, p.ej. `??`), cubrirla. Nada de
  `v8 ignore` (decisión 1): si una rama es inalcanzable, se reporta para decidir si se borra.
- [ ] **Paso 5:** commit `Lleva la API al 100% de cobertura`.

---

### Task 6: ~~CI con integración~~ — DESCARTADA (decisión 2)

El piso se aplica en el `pre-push` (task 1, paso 4). El CI de GitHub sigue corriendo solo unit.

---

### Task 7: Smoke de la ingesta (el hueco del refactor)

**Por qué:** la reestructura movió 20+ archivos de la ingesta y nunca se ejecutó el entry point.
`typecheck` valida imports, pero no lo que se resuelve en runtime (rutas a workers, `require.main`,
cadenas de flags en `index.ts`).

**Archivos:**
- Crear: `src/__tests__/ingesta-smoke.int.test.ts`: lanza el entry point REAL como proceso hijo
  (`execFile("npx", ["tsx", "src/ingesta/index.ts", ...flags], { env: { ...process.env, DATABASE_URL: process.env.TEST_DATABASE_URL } })`)
  con modos que no salen a la red:

| Flags | Semilla | Esperado |
|---|---|---|
| `--normalizar` | 1 fila en `raw_impo_textos_leyes` con un HTML mínimo de IMPO (reusar un fixture existente de `src/__tests__/fixtures/`) + su fila en `raw_parlamento_leyes_promulgadas` | exit 0 y 1 fila en `leyes` con sus artículos |
| `--sugerencias --dry-run` | nada | exit 0, no escribe en `sugerencias_query` |
| `--sugerencias --revisar` | nada | exit 0 |

  Timeout del test: 60 s (arranca `tsx` y corre migraciones).

  **OJO — NO probar flags desconocidos ni `index.ts` sin flags:** caen en el `else` final, que
  corre `backfill()` contra parlamento.gub.uy (red real desde CI). Solo modos sin red.

- [ ] **Paso 1:** escribir los 3 casos; correr; si `--normalizar` falla por una ruta rota, es
  justo el tipo de bug buscado → parar y reportar.
- [ ] **Paso 2:** commit `Agrega un smoke test del entry point de la ingesta`.
- [ ] **Paso 3 (manual, lo corre Opus, con red):**
  `DATABASE_URL=postgresql:///uruleyes_prodlocal npx tsx src/ingesta/index.ts --diario --dry-run`
  → debe listar las leyes de la ventana de 14 días sin escribir. Resultado al reporte final (y al
  bloqueante del PR del refactor).

---

## Reporte final

Tabla antes/después de `npm run test:cobertura` por carpeta, la lista de ramas que resultaron
inalcanzables (si hubo) y cualquier bug que los tests hayan destapado.
