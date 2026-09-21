# Fix: la norma promovida por alias pierde su fragmento "nombrada por título" — Plan de implementación

> **Para agentes:** SUB-SKILL REQUERIDO: superpowers:subagent-driven-development (recomendado) o
> superpowers:executing-plans. Los pasos usan checkboxes (`- [ ]`).

**Objetivo:** que una norma que entra a `/api/buscar/leyes` por INSERCIÓN de alias (no la trajo ni
el FTS ni la semántica) y cuyo título completo coincide con la query muestre el fragmento del
prefijo de la ley (`articulo: null`), igual que cualquier otra norma nombrada por título.

**Arquitectura:** el handler arma `tituloPorId` solo con `datosCandidatos` (= `ftsIds ∪ semIds`).
`aplicarPromocionAlias` puede insertar un id que no está ahí → `filtrarPromoviblesTitulo` no lo
ve → `sqlDetallesLeyes` le elige un artículo profundo. Fix: completar el mapa con los ids de la
página que faltan, con una query extra que SOLO se paga cuando hay faltantes (en la práctica,
búsquedas con alias que insertó). Es el fix propuesto en
`docs/CODE-REVIEW-rama-refactor-2026-08-14.md` §"🟠 MEDIA — La norma promovida por alias…".

**Stack:** TypeScript, Express, `pg`, vitest + supertest, Postgres efímero (`scripts/con-pg-efimero.sh`).

**Spec:** `docs/CODE-REVIEW-rama-refactor-2026-08-14.md` (hallazgo 🟠 #1).

## Restricciones globales

- Rama: `refactor/etapa-1-fundaciones` (no crear rama nueva; NO pushear — el push lo hace Mauro).
- Cero cambio de comportamiento fuera del caso alias-insertado: en búsquedas sin inserción NO debe
  haber queries nuevas a la DB (ese era el ahorro de roundtrip de `dfc4102`, se conserva).
- SQL solo parametrizado (`$1`), sin interpolar.
- Nombres y comentarios en español, mismo estilo/densidad de JSDoc que el archivo.
- Commits firmados con GPG (config local del repo); si falla por lock, ver memoria `project_firma_gpg`.

---

### Task 1: Test de integración que reproduce el bug (ROJO) + fix (VERDE)

**Archivos:**
- Crear: `src/__tests__/api.alias-fragmento.int.test.ts`
- Modificar: `src/api/buscar/leyes.ts:386-392` (armado de `promovibles`) y el JSDoc de
  `detallesLeyes` (`src/api/buscar/leyes.ts:225-234`).

**Interfaces:**
- Consume (ya existen, no cambian): `datosCandidatosLeyes(ids: number[]): Promise<DatosCandidatoLey[]>`
  (closure en `leyes.ts:259`), `filtrarPromoviblesTitulo(ids, tituloPorId: Map<number, string | null>, queryNormalizada): number[]`
  (`leyes-core.ts:107`), `recargarAliasLeyes()` (`src/comun/alias-leyes-db.ts:20`),
  `setAliasLeyes(mapa)` (`src/api/buscar/interpretar.ts:429`), `crearApp()` (`src/api/server.ts`).
- Produce: nada nuevo exportado.

**Cómo se reproduce el bug en test.** En prod, "codigo civil" deja al Código Civil fuera de la
ventana FTS (`BUSCAR_CANDIDATOS_FTS`, 200) y el alias lo inserta. En el test se achica la ventana a
**1** y se siembra una norma "ruido" que le gana por `ts_rank`. El ruido es una **modificatoria**
(`esModificatoria` → no promovible por título), así la REGLA 1 no la toca. El alias
`"codigo civil" → "impo-codigo-codigo-civil"` ya lo siembra `ejecutarMigraciones()`
(`migrations.ts:719`); basta sembrar una ley con ese `fuente_id` y recargar el mapa en memoria.

La env var se fija con `vi.hoisted` porque `CANDIDATOS_FTS` es constante de módulo
(`server-comun.ts:361`) y los imports estáticos se evalúan antes que el cuerpo del archivo. Todos
los módulos de `api/` se importan DINÁMICAMENTE en `beforeAll` para que vean esa env y compartan
la misma instancia de `interpretar.ts` que usa la app.

- [ ] **Paso 1: Escribir el test (debe fallar)**

Crear `src/__tests__/api.alias-fragmento.int.test.ts`:

```ts
/**
 * Test de INTEGRACIÓN del fragmento de la norma promovida por ALIAS que
 * INSERTA (la norma no vino ni del FTS ni de la semántica). Hallazgo 🟠 #1
 * de docs/CODE-REVIEW-rama-refactor-2026-08-14.md: el handler de
 * /api/buscar/leyes calculaba los ids "nombrados por título" solo con los
 * títulos de `datosCandidatos` (= ftsIds ∪ semIds), así que el id insertado
 * por el alias quedaba afuera y el fragmento salía de un artículo profundo
 * (el art. 187 del Código Civil) en vez del prefijo de la ley — la
 * regresión exacta que el PR #36 vino a evitar.
 *
 * Cómo se reproduce el caso real ("codigo civil" deja al Código Civil fuera
 * de la ventana FTS): BUSCAR_CANDIDATOS_FTS=1 + una norma "ruido" que le
 * gana por ts_rank. El ruido es una MODIFICATORIA para que la REGLA 1
 * (promoción por título) no la toque. La semántica va apagada (FTS puro y
 * determinista, sin modelo ONNX), mismo mock que
 * api.promocion-titulo.int.test.ts.
 *
 * Archivo APARTE porque CANDIDATOS_FTS es constante de módulo: se fija con
 * vi.hoisted ANTES de que se evalúe cualquier import, y todo lo de api/ se
 * importa dinámicamente en beforeAll.
 */
import { describe, it, beforeAll, afterAll, expect, vi } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { pool } from "../comun/db";
import { ejecutarMigraciones } from "../comun/migrations";
import { vectorALiteral } from "../comun/embeddings/core";

vi.hoisted(() => {
  process.env.BUSCAR_CANDIDATOS_FTS = "1";
});

const HAY_DB = !!process.env.TEST_DATABASE_URL;
const suite = HAY_DB ? describe : describe.skip;

vi.mock("../comun/embeddings/pool", () => ({
  semanticaDisponible: vi.fn(async () => false),
  embeberConsulta: vi.fn(async () => []),
  precalentarConsultas: vi.fn(async () => {}),
  vectorALiteral: (v: number[]) => vectorALiteral(v),
}));

// Mismo fuente_id al que apunta el alias sembrado por ejecutarMigraciones()
// ("codigo civil" → migrations.ts, ALIAS de códigos).
const FUENTE_CC = "impo-codigo-codigo-civil";
const FUENTE_RUIDO = "parlamento-ley-78001";
const Q = "codigo civil";

const TEXTO_ARRANQUE_CC = "Disposiciones generales sobre el estado civil de las personas.";
// Menciona "Código Civil" a propósito: es lo que hace que el LATERAL de
// sqlDetallesLeyes lo elija como fuente del fragmento si la norma NO está
// marcada como nombrada por título (el bug).
const TEXTO_ART_187_CC =
  "Las medidas provisionales de divorcio previstas en este Código Civil se rigen por el presente artículo.";

async function sembrar(): Promise<void> {
  await pool.query(`TRUNCATE leyes, leyes_articulos RESTART IDENTITY CASCADE`);

  // EL CÓDIGO CIVIL: una sola mención de los términos en el texto (queda
  // debajo del ruido por ts_rank → fuera de la ventana FTS de 1).
  await pool.query(
    `INSERT INTO leyes (fuente_id, numero_ley, tipo_norma, titulo, fecha_promulgacion, texto_completo, acceso, vigencia)
     VALUES ($1, NULL, 'codigo', 'Código Civil', '1868-01-01', $2, 'completo', 'vigente')`,
    [FUENTE_CC, TEXTO_ARRANQUE_CC],
  );
  await pool.query(
    `INSERT INTO leyes_articulos (fuente_id, ordinal, numero, texto) VALUES
       ($1, 1, '1', $2),
       ($1, 187, '187', $3)`,
    [FUENTE_CC, TEXTO_ARRANQUE_CC, TEXTO_ART_187_CC],
  );

  // EL RUIDO: modificatoria (no promovible por título) que repite los
  // términos en título y texto para ganarle al Código Civil por ts_rank.
  await pool.query(
    `INSERT INTO leyes (fuente_id, numero_ley, titulo, fecha_promulgacion, texto_completo, acceso, vigencia)
     VALUES ($1, 78001, 'MODIFICACIONES AL CODIGO CIVIL', '2020-01-01', $2, 'completo', 'vigente')`,
    [
      FUENTE_RUIDO,
      "Se modifica el codigo civil. El codigo civil queda redactado asi. " +
        "Toda referencia al codigo civil se entendera hecha al codigo civil modificado.",
    ],
  );
}

suite("API de integración — fragmento de la norma insertada por alias", () => {
  let app: Express;
  let setAliasLeyes: (mapa: Record<string, number | string>) => void;
  let recargarAliasLeyes: () => Promise<void>;
  let limpiarCacheBusqueda: () => void;

  beforeAll(async () => {
    await ejecutarMigraciones();
    await sembrar();
    ({ setAliasLeyes } = await import("../api/buscar/interpretar"));
    ({ recargarAliasLeyes } = await import("../comun/alias-leyes-db"));
    ({ limpiarCacheBusqueda } = await import("../api/middleware"));
    await recargarAliasLeyes();
    const { crearApp } = await import("../api/server.js");
    app = crearApp();
  });

  afterAll(async () => {
    await pool.end();
  });

  it("precondición: sin el alias, el Código Civil NO entra (quedó fuera de la ventana FTS)", async () => {
    // Si esto dejara de cumplirse, el test de abajo pasaría trivialmente:
    // el Código Civil vendría del FTS y ya tendría su título en
    // datosCandidatos, sin inserción de por medio.
    setAliasLeyes({});
    try {
      limpiarCacheBusqueda();
      const r = await request(app).get("/api/buscar/leyes?q=" + encodeURIComponent(Q));
      expect(r.status).toBe(200);
      const fuentes = r.body.data.map((l: { fuente_id: string }) => l.fuente_id);
      expect(fuentes).toContain(FUENTE_RUIDO);
      expect(fuentes).not.toContain(FUENTE_CC);
    } finally {
      await recargarAliasLeyes();
    }
  });

  it("con el alias: el Código Civil queda primero y su fragmento sale del prefijo, no del art. 187", async () => {
    limpiarCacheBusqueda();
    const r = await request(app).get("/api/buscar/leyes?q=" + encodeURIComponent(Q));
    expect(r.status).toBe(200);
    expect(r.body.data[0].fuente_id).toBe(FUENTE_CC);
    const hit = r.body.data[0];
    expect(hit.articulo).toBeNull();
    expect(hit.fragmento).not.toContain("divorcio");
  });

  it("el ruido (modificatoria, sí vino del FTS) conserva su fragmento normal", async () => {
    // Control: el fix completa títulos SOLO de los ids faltantes; no cambia
    // qué normas se consideran nombradas por título.
    limpiarCacheBusqueda();
    const r = await request(app).get("/api/buscar/leyes?q=" + encodeURIComponent(Q));
    const ruido = r.body.data.find((l: { fuente_id: string }) => l.fuente_id === FUENTE_RUIDO);
    expect(ruido).toBeDefined();
    expect(ruido.fragmento).toContain("<b>");
  });
});
```

- [ ] **Paso 2: Correrlo y verificar que falla POR LA RAZÓN CORRECTA**

Run: `npm run test:integracion:efimero -- src/__tests__/api.alias-fragmento.int.test.ts`

Esperado:
- test 1 (precondición) → **PASS**. Si falla, el fixture no reproduce la situación (el Código
  Civil entra por FTS igual): NO seguir. Hay que ajustar el ruido (más repeticiones) hasta que la
  precondición pase. Reportarlo en vez de tocar el código de producción.
- test 2 → **FAIL** en `expect(hit.articulo).toBeNull()` con `Received: "187"`. Cualquier otra falla
  (500, `data[0]` distinto, etc.) NO es el bug: parar y reportar.
- test 3 → PASS.

- [ ] **Paso 3: Implementar el fix mínimo**

En `src/api/buscar/leyes.ts`, reemplazar:

```ts
    const pagina = ordenados.slice(offset, offset + pageSize);
    const promovibles = filtrarPromoviblesTitulo(
      pagina,
      new Map(datosCandidatos.map(f => [f.id, f.titulo])),
      queryNormalizada
    );
```

por:

```ts
    const pagina = ordenados.slice(offset, offset + pageSize);
    // La promoción por alias puede INSERTAR un id que no vino de ninguna
    // rama, así que no está en `datosCandidatos`: sin su título,
    // filtrarPromoviblesTitulo no lo reconoce como "nombrado por título" y
    // el fragmento sale de un artículo profundo (el art. 187 del Código
    // Civil). Se completan solo los faltantes: la query extra se paga
    // únicamente cuando hubo inserción, no en cada búsqueda.
    const tituloPorId = new Map(datosCandidatos.map(f => [f.id, f.titulo]));
    const faltantes = pagina.filter(id => !tituloPorId.has(id));
    for (const f of await datosCandidatosLeyes(faltantes)) tituloPorId.set(f.id, f.titulo);
    const promovibles = filtrarPromoviblesTitulo(pagina, tituloPorId, queryNormalizada);
```

(`datosCandidatosLeyes([])` ya devuelve `[]` sin tocar la DB — `leyes.ts:260` — así que en el caso
sin faltantes no hay roundtrip.)

Y en el JSDoc de `detallesLeyes` (`leyes.ts:230-233`), reemplazar:

```
   * calculados a partir de `datosCandidatos`, que ya trae el título de
   * todos los candidatos para la REGLA 1 del ranking — así el fragmento no
   * cuesta un roundtrip nuevo a la DB por búsqueda.
```

por:

```
   * calculados a partir de `datosCandidatos`, que ya trae el título de
   * todos los candidatos para la REGLA 1 del ranking — así el fragmento no
   * cuesta un roundtrip nuevo a la DB por búsqueda. La excepción es el id
   * que INSERTA la promoción por alias (no es candidato): su título se
   * trae aparte, y solo en ese caso.
```

- [ ] **Paso 4: Correr el test y verificar que pasa**

Run: `npm run test:integracion:efimero -- src/__tests__/api.alias-fragmento.int.test.ts`
Esperado: 3/3 PASS.

- [ ] **Paso 5: Prueba de mutación rápida del test**

Revertir SOLO la línea `for (const f of await datosCandidatosLeyes(faltantes)) ...` (comentarla),
correr el mismo comando → test 2 debe volver a FALLAR con `Received: "187"`. Restaurar la línea.
(Confirma que el test fija el fix y no pasa por el fixture.)

- [ ] **Paso 6: Suite completa**

Run: `./test-all.sh --int` con base efímera: `bash scripts/con-pg-efimero.sh ./test-all.sh --int`
Esperado: typecheck ✓, lint ✓, unit ✓, integración ✓ (600 unit + 268 int de la última corrida,
más los 3 nuevos = 271). Si algo falla, pegar la salida completa; no "arreglar" tests ajenos.

- [ ] **Paso 7: Verificar contra el commit, no contra el working tree**

(Gotcha del merge del 2026-08-21.) No dejar `CLAUDE.md` (cambio ajeno, sin commitear) en el commit:

```bash
git add src/__tests__/api.alias-fragmento.int.test.ts src/api/buscar/leyes.ts docs/superpowers/plans/2026-09-21-fix-alias-fragmento.md
git status --short   # CLAUDE.md debe seguir como " M" (sin stagear)
```

- [ ] **Paso 8: Commit**

```bash
git commit -m "$(cat <<'EOF'
Completa el título de la norma insertada por alias antes de elegir su fragmento

La promoción por alias puede insertar una norma que no trajo ninguna rama
(el caso "codigo civil"). Su título no estaba en datosCandidatos, así que
filtrarPromoviblesTitulo no la marcaba como nombrada por título y el
fragmento salía del art. 187 en vez del prefijo de la ley: la regresión
que el PR #36 vino a evitar, reintroducida en el port dfc4102. Se traen
solo los títulos faltantes, así la query extra se paga únicamente cuando
hubo inserción.

Hallazgo 🟠 #1 de docs/CODE-REVIEW-rama-refactor-2026-08-14.md.

Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>
EOF
)"
git show --stat HEAD
```

---

### Task 2: Cerrar el hallazgo en el review

**Archivos:**
- Modificar: `docs/CODE-REVIEW-rama-refactor-2026-08-14.md` (sección "🟠 MEDIA — La norma promovida
  por alias…", línea 29).

- [ ] **Paso 1:** Agregar al final de esa sección:

```markdown
**✅ RESUELTO 2026-09-21** en `<hash del commit de la Task 1>`: se completan los títulos de los ids
de la página que faltan en `datosCandidatos`. Test: `src/__tests__/api.alias-fragmento.int.test.ts`
(reproduce el caso real con `BUSCAR_CANDIDATOS_FTS=1`; incluye precondición y control).
```

- [ ] **Paso 2: Commit**

```bash
git add docs/CODE-REVIEW-rama-refactor-2026-08-14.md
git commit -m "$(cat <<'EOF'
Marca como resuelto el hallazgo del alias y el fragmento en el review

Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>
EOF
)"
```

---

### Verificación opcional (Opus, no el subagente)

Contra la réplica local de prod (`uruleyes_prodlocal`), levantar la API de la rama y buscar
`codigo civil`: el primer resultado (`impo-codigo-codigo-civil`) tiene que traer `articulo: null`.
No usar la API de prod (el cambio no está desplegado).
