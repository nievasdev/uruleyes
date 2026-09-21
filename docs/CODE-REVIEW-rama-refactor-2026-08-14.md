# Code review — rama `refactor/etapa-1-fundaciones` (2026-08-14)

Revisión de los 17 commits de la rama contra `main` remoto (`719c0a4`), **ya pusheada**, sin PR
abierto todavía. Cubre tres cosas de naturaleza distinta que quedaron en la misma rama:

1. Las **5 etapas del refactor** de `server.ts` (`28dd8f9`, `7b04946`, `370bf44`, `6ac0b90`).
2. La **reestructura de carpetas** (`34e9797`…`13afdda`) — ya tuvo su propio review el 2026-08-07
   (`CODE-REVIEW-reestructura-2026-08-07.md`); acá solo se re-verifica lo que quedó abierto.
3. Los **dos commits del 2026-08-14**: el merge de main (`0267789`) y el port del fragmento por
   artículo (`dfc4102`).

---

## Qué se verificó

- `./test-all.sh --int` sobre la rama: typecheck ✓, lint ✓, **545 unit** ✓, **234 integración** ✓.
- Cada handler mudado, línea por línea, contra el `Scrapper/src/server.ts` de main: `/api/raw/*`,
  `/api/leyes*`, `/api/sentencias*`, `POST /api/feedback`, `/api/buscar/sentencias`,
  `/api/buscar/articulos` y el orden de montaje de middlewares en `server.ts`. Son mudanzas
  fieles: mismo SQL, mismos params, mismo orden `rate-limit → cache → back-pressure`, mismas
  exenciones de `/health` y del client-secret.
- Que el `import("./server-comun.js")` dinámico de `eventos.ts` resuelva de verdad bajo `tsx` +
  `"type": "commonjs"` (repro mínimo aparte). El patrón es válido.

---

## Hallazgos

### 🟠 MEDIA — La norma promovida por alias pierde su fragmento "nombrada por título"

`src/api/buscar/leyes.ts:307`. **Verificado leyendo el código; es un defecto introducido HOY, en
el port del fragmento (`dfc4102`), no algo que viniera de main.**

El código de main calculaba los ids promovibles con un `SELECT id, titulo FROM leyes WHERE
id = ANY(<ids de la página>)` fresco, así que veía **todos** los ids de la página. El port los
deriva de `datosCandidatos`, que solo cubre `ftsIds ∪ semIds` — y ahí está el agujero:
`aplicarPromocionAlias` **INSERTA** el id promovido aunque no haya salido de ninguna rama
(`insertado === true`), que es exactamente el caso para el que se creó el alias ("codigo civil"
no lo traía el FTS). Para ese id, `tituloPorId.get(id)` da `undefined`,
`filtrarPromoviblesTitulo` devuelve false, y `sqlDetallesLeyes` le muestra el fragmento del
artículo que matchee — el art. 187 sobre divorcio — en vez del prefijo de la ley.

Es **la regresión exacta que el PR #36 fue escrito para evitar**, reintroducida por el ahorro del
roundtrip. El ahorro sigue valiendo, pero tiene que completar los títulos faltantes:

```ts
const tituloPorId = new Map(datosCandidatos.map(f => [f.id, f.titulo]));
const faltantes = pagina.filter(id => !tituloPorId.has(id));
if (faltantes.length > 0) {
  for (const f of await datosCandidatosLeyes(faltantes)) tituloPorId.set(f.id, f.titulo);
}
const promovibles = filtrarPromoviblesTitulo(pagina, tituloPorId, queryNormalizada);
```

Así la query extra se paga SOLO cuando hubo inserción (un id, y solo en las búsquedas con alias),
no en todas las búsquedas como hacía main.

**Ningún test lo detectó**, y ese es el dato más importante del hallazgo: los 10 tests de
integración del fragmento que trajo el merge no cubren la combinación alias+fragmento.

**✅ RESUELTO 2026-09-21** en `138259a`: se completan los títulos de los ids de la página que
faltan en `datosCandidatos`. Test: `src/__tests__/api.alias-fragmento.int.test.ts` (reproduce el
caso real con `BUSCAR_CANDIDATOS_FTS=1`; incluye precondición, control, y un test que cuenta las
queries para fijar que sin inserción no se paga el roundtrip extra). Verificado con dos mutantes
(sin completar títulos / completando siempre), ambos detectados, y cobertura v8 al 100% de
sentencias y ramas en las líneas del fix.

### 🟠 MEDIA — El primer deploy automático después de mergear va a fallar

`.github/workflows/ci.yml:39`. Ya estaba en el review del 2026-08-07 y **sigue sin resolverse**;
este review le agrega una segunda mitad que no se había visto:

1. El paso corre `/opt/deploy/uruleyes/deploy.sh prod`, pero ese archivo recién aparece en el
   server DESPUÉS del `git pull`… que ocurre ADENTRO de `deploy.sh`. En el server el script
   todavía vive en `/opt/deploy/uruleyes/Scrapper/deploy.sh`.
2. **Lo nuevo:** `deploy.sh` ahora hace `cd` a la raíz del repo y exige `.env.prod` ahí, pero en
   el server `.env.prod`/`.env` son archivos **untracked** que viven en `Scrapper/`. Así que aun
   después de un `git pull` manual, la corrida aborta con `Falta .env.prod`.

Requiere un paso manual único en el host (mover los `.env*`, correr el script por la ruta vieja
una vez) que hay que dejar escrito ANTES de mergear.

### 🟠 MEDIA — El mapa de arquitectura y las recetas de cron quedaron en la estructura vieja

`CLAUDE.md:130` y `README.md:41-98`. El CLAUDE.md unificado sigue listando `src/index.ts`,
`src/db.ts`, `src/busqueda.ts`, `src/embeddings.ts`, `src/server.ts`, y el README documenta el
cron como `npx tsx src/index.ts --diario`.

**`src/index.ts` ya no existe** (verificado: ahora es `src/ingesta/index.ts`). O sea que esto no
es solo documentación desactualizada: **son las líneas que corren en el host**. El cron de las 7am
y los chequeos `--solo-novedades` de cada 2h se rompen en silencio después del merge, y con ellos
la cadena diaria scrape→textos→normalizar→resúmenes→embeddings, hasta que alguien edite el
crontab. Lo mismo para `deploy/uruleyes-sentencias.service`, que se actualizó en el repo pero hay
que reinstalarlo en el host.

### 🟡 BAJA — Cambio de contrato: `filtros.numero_articulo` ahora es string

`src/api/buscar/interpretar.ts:123`. `numeroArticulo` pasó de `number | null` a `string | null`
(para poder cargar los romanos de anexos/tratados) y se devuelve tal cual en `metaBusqueda`
(`server-comun.ts:500`). El frontend lo declara `number | null`
(`uruleyes-frontend/src/data/buscar.ts:55`).

Hoy no rompe nada en runtime porque el frontend solo hace `!= null` (`Buscador.tsx:335`), pero el
tipo declarado quedó mintiendo, y cualquier `===` contra un número o aritmética futura falla en
silencio. Conviene corregir el tipo del frontend en la misma release.

### 🟡 BAJA — Dependencia invertida: `comun/` importa de `api/`

`src/comun/sinonimos-db.ts:17` y `src/comun/alias-leyes-db.ts:17` importan
`setSinonimos`/`setAliasLeyes`/`SINONIMOS` de `../api/buscar/interpretar`. Ya estaba en el review
del 2026-08-07 y **sigue igual**: la capa compartida depende de la capa API, y cualquier entry
point de ingesta que toque esos módulos arrastra `api/buscar` al proceso del pipeline.

Dado el objetivo declarado del refactor (núcleo/cáscara, slices verticales), el registro de
sinónimos/alias debería vivir en `comun/` y que `interpretar.ts` lo consuma, no al revés.

### 🟡 BAJA — La regla ESLint nueva no cubre la forma dominante de armar SQL del repo

`eslint-rules/sql-no-unsafe-interpolation.js:29`. `esFragmentoSql` solo dispara cuando el template
**mismo** arranca con `SELECT|INSERT|UPDATE|DELETE|WITH`, y `derivaDeReq` es puramente sintáctico
(no rastrea variables). Pero el patrón que domina el código arma fragmentos en variables
intermedias (`columnas`, `lateral`, `whereSql`, `citaWhere` en `leyes-core.ts` / `api/leyes.ts`) y
los interpola como identificadores pelados en el template final: un valor derivado de `req` que
llegue al SQL por cualquiera de esos caminos **no** activa la regla, y un template que empiece con
una interpolación tampoco.

Sirve como tripwire barato, pero el JSDoc y el CLAUDE.md no deberían dar a entender que cierra el
agujero de inyección.

---

## Lo que está bien

- **Las mudanzas son mudanzas.** Los handlers movidos a routers son idénticos línea por línea a
  los de main; el orden de middlewares y las exenciones de auth se preservaron.
- **El corte núcleo/cáscara aguanta el primer cambio real que le tocó.** El port del fragmento
  entró como SQL puro en `leyes-core.ts` + tres líneas en la cáscara, y encima permitió eliminar
  un roundtrip que main paga en cada búsqueda (con la salvedad del hallazgo 🟠 de arriba).
- **El merge no perdió trabajo de main.** `HEAD..origin/main` = 0 commits; los renames se
  resolvieron a mano donde git no podía (romanos.ts, el duplicado de titulo-matching.ts).
- **El tipo `DatosCandidatoLey.titulo` dejó de mentir** (`string` → `string | null`): escondía un
  500 por `toLowerCase()` sobre null, latente también en el ranking, no solo en el fragmento.
- **545 + 234 tests en verde**, incluidos los 10 de integración del fragmento que vinieron con el
  merge de main.

---

## Lo que NO se verificó

- **El estado real del server.** El review del 2026-08-07 sí lo había chequeado por SSH; en esta
  sesión `tailscale ssh` rechazó la conexión, así que los hallazgos 2 y 3 se apoyan en lo que dice
  el repo, no en lo que hay hoy en el host. **Hay que confirmar a mano** dónde está `deploy.sh`,
  dónde están los `.env*` y qué invoca exactamente el crontab antes de mergear.
- **Nada se probó en un navegador**, ni contra la base de producción.
- **El pipeline de ingesta nunca se corrió** con la estructura nueva — sigue siendo el hueco de
  cobertura más grande de toda la rama (se movieron 20+ archivos y solo los cubren tests).
  `--diario --dry-run` es el chequeo más barato que toca la cadena completa.
- **La combinación alias + fragmento** no tiene test (ver hallazgo 🟠 primero).
- **Latencia**: el `LATERAL` del fragmento se portó con las mediciones del PR #36 como referencia,
  pero no se volvió a medir sobre esta rama.

---

## Recomendación

Arreglar el 🟠 del alias antes de abrir el PR: es un defecto propio, chico y localizado, y hoy
anula en silencio el fix por el que se hizo el PR #36. Los otros dos 🟠 son de despliegue, no de
código: no bloquean el PR pero sí el merge, y conviene que el PR los liste como pasos manuales
para no repetir el olvido del 2026-08-07.
