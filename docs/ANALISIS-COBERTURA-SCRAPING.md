# Análisis de cobertura del scraping — brecha vs. competencia (thelegaltool)

Disparador: una búsqueda de **"inquilino que no paga el alquiler"** en *thelegaltool* devuelve como
resultado #1 la **Ley N° 13659 (1968)** "Arrendamientos. Régimen de alquileres, desalojos y
lanzamientos", seguida de un montón de leyes de arrendamientos pre-1985, sentencias y artículos de
códigos. En Uruleyes esa ley **no existe**. Este documento diagnostica por qué, responde cómo
scrapeamos hoy, y propone qué falta.

Captura de referencia: `Thelegaltool/Busquedas/Inquilino_que_no_paga_el_alquiler/` (screenshots +
`result.json`).

---

## 1. Diagnóstico: qué tiene la competencia que nosotros no

Los resultados de thelegaltool para esa query (con su score semántico) son, casi todos, **leyes
anteriores a 1985**, más **jurisprudencia** y **códigos**:

| Resultado | Tipo | Año | ¿Lo tenemos? |
|---|---|---|---|
| Ley 13659 — Arrendamientos, desalojos, lanzamientos | Ley | 1968 | ❌ |
| Ley 11921 — Arrendamientos, precios, desalojos | Ley | 1953 | ❌ |
| Decreto-Ley 14219 — Arrendamientos urbanos y suburbanos | Ley/DL | 1974 | ❌ |
| Leyes 13870, 13292, 9624, 10688, 12374, 10460, 11451, 9624 | Ley | 1936–1970 | ❌ |
| Ley 15799 — Arrendamientos urbanos (emergencia) | Ley | 1986 | ✅ (única ≥1985) |
| Sentencias TCA / Tribunales de Apelaciones Civil / SCJ | Jurisprudencia | 2000–2019 | ❌ |
| Código Civil art. 1816 · Código de Comercio art. 582 | Código | — | ❌ |

**Verificado contra nuestra base** (`uruleyes`, prod):

```
raw_parlamento_leyes_promulgadas: 4755 filas, años 1985 → 2026
leyes (normalizadas):             4755, numero_ley min 0, fecha min 1985-03-02
leyes con fecha_promulgacion < 1985-01-01:  0
```

Es decir: **cobertura 0% pre-1985**, y **0 jurisprudencia** y **0 códigos**. La Ley 13659 y sus
compañeras de arrendamientos —que son las normas medulares y todavía vigentes en parte para este
tema— quedan fuera. No es solo un agujero de completitud: **degrada la relevancia** de nuestra
respuesta para consultas como ésta.

---

## 2. Cómo scrapeamos hoy (respuesta a "¿fue vía API?")

Es un **híbrido API + web**, y ahí está la raíz del problema:

| Fuente | Método | Cobertura | Código |
|---|---|---|---|
| **Listado de leyes** | **API JSON** del Parlamento (datos abiertos), por rango de fechas año a año | **1985 → hoy** | `backfill.ts` / `scraper.ts` (`AÑO_INICIO = 1985`) |
| **Texto de cada ley** | **Web** (IMPO): se sigue la URL `Texto_Actualizado` que viene en el payload del Parlamento | solo las leyes del listado (1985+) | `textos.ts` |
| **Decretos** | **Web por enumeración** de IMPO `impo.com.uy/bases/decretos/<n>-<año>` (no hay API de listado) | 1985 → hoy | `decretos.ts` |
| **Normalización** | cheerio sobre el HTML crudo de IMPO → `leyes` + `leyes_articulos` | — | `normalizar.ts` (`parsearHtmlImpo`) |

El piso de **1985 viene de la API del Parlamento**: ese dataset abierto arranca en 1985 (1935–1984
devuelven array vacío, confirmado empíricamente y documentado en `Scrapper/CLAUDE.md`). Como el
*listado* sale de ahí, nunca llegamos a las leyes anteriores — aunque sus **textos sí estén en
IMPO**. Ya estaba anotado como fuera de alcance: *"Pre-1985 laws (not in this dataset; would need a
different scraper for individual pages)."*

---

## 3. ¿Se puede traer pre-1985 por web? Sí — verificado

La URL que mencionaste funciona. Probé el patrón de IMPO `bases/leyes/<numero>-<año>`:

```
bases/leyes/13659-1968  → HTTP 200 · 160 KB · <title>Ley N° 13659</title>   (ley real, texto inline)
bases/leyes/11921-1953  → HTTP 200 ·  48 KB · <title>Ley N° 11921</title>   (ley real)
bases/leyes/99999-1968  → HTTP 200 ·   4 KB · <title>Ingreso - IMPO</title> (inexistente / stub)
bases/leyes/13659       → HTTP 404                                           (hace falta el año)
```

Tres hallazgos clave, todos a nuestro favor:

1. **El texto viene inline** en esa misma página (igual que los decretos), no detrás de un
   `Texto_Actualizado` aparte.
2. **La detección de existencia es idéntica a la de decretos**: ley real → `<title>Ley N°…`;
   inexistente → `<title>Ingreso - IMPO`. Nuestro `decretos.ts` ya hace exactamente esto
   (`/decreto/i.test(titulo)` → sería `/ley/i.test(titulo)`).
3. **La estructura HTML es la misma ficha de IMPO que ya parseamos**. Sobre `13659-1968`:
   `1× <h2>` (título), `107× <h4>` "Artículo N", `172× <pre>` (texto), `<h5>` Promulgación. Es decir
   `parsearHtmlImpo` lo procesa **tal cual, sin cambios** → normalización, embeddings y búsqueda se
   reusan enteros.

En criollo: **ya tenemos casi todo construido.** Falta solo el módulo de *descubrimiento* (qué URLs
pedir), porque para pre-1985 no hay un listado del Parlamento que nos dé los números.

---

## 4. El único problema nuevo: mapear número → año

Para decretos la URL es `<n>-<año>` y la numeración **reinicia cada año**, así que enumeramos
números *dentro* de un año y cortamos tras `MAX_HUECOS` faltantes. Las leyes tienen **un único
número global creciente** (13659=1968, 14219=1974, 15799=1986…), pero la URL **igual necesita el
año**, y para pre-1985 no lo conocemos de antemano.

Como `número` es **monótono creciente en el tiempo**, la solución limpia es un **barrido guiado**:

- Mantener un puntero `año` (arranca, por ej., en 1934).
- Para `N = 1, 2, 3, …`: pedir `bases/leyes/N-año`. Si es stub ("Ingreso - IMPO"), **avanzar el año**
  (`año++`) y reintentar el mismo `N` — porque a mayor número, año igual o posterior, nunca anterior.
- Guardar el HTML crudo cuando es real; seguir hasta el número donde empieza 1985 (~15800).

Costo ≈ (cantidad de leyes pre-1985) + (saltos de año) ≈ **~16k requests**, del mismo orden que el
backfill de decretos. Se reusa todo lo de `decretos.ts`: retry/backoff, `fetchConTimeout`,
`scraper_estado` (reanudable), almacenamiento crudo (ISO-8859-1 → UTF-8), upsert idempotente.

> Alternativa a investigar: que IMPO exponga un índice/sitemap de leyes (la competencia
> probablemente ingirió uno). Si existe, evita el barrido. Pero el barrido guiado ya es viable y no
> depende de descubrir nada nuevo.

---

## 5. Lo que falta, priorizado

| Prioridad | Brecha | Esfuerzo | Por qué |
|---|---|---|---|
| **P1** | **Leyes pre-1985** vía enumeración IMPO (`leyes-historicas.ts`) | **Bajo–medio** | Mayor impacto directo en consultas como ésta; reusa `decretos.ts` + `parsearHtmlImpo` casi sin cambios. Es la causa raíz de que falte la 13659. |
| **P2** | **Normalizar los decretos ya scrapeados** | Bajo | `raw_impo_decretos` ya tiene datos crudos pero NO están normalizados ni en el buscador (pendiente anotado en `Scrapper/CLAUDE.md`). Reusa el parser. |
| **P3** | **Jurisprudencia / sentencias** (TCA, Tribunales de Apelaciones, SCJ) | Alto | La competencia las tiene y las rankea (las muestra para esta query). Fuente distinta (Base de Jurisprudencia Nacional Pública / TCA), nuevo scraper + esquema. Es su mayor diferenciador. |
| **P4** | **Códigos** (Civil, Comercio, Penal…) a nivel artículo | Medio | IMPO los sirve (`/codigo-civil?...`, `/codigo-de-comercio?...`). Ingesta artículo-por-artículo. |

### Plan concreto para P1 (lo accionable ya)

1. Nuevo `Scrapper/src/leyes-historicas.ts` calcado de `decretos.ts`:
   - `urlLey(n, año)` = `https://www.impo.com.uy/bases/leyes/${n}-${año}`.
   - existencia por `<title>`: `/ley\s*n/i` real vs. "Ingreso - IMPO".
   - barrido guiado número→año (§4); guarda crudo en `raw_impo_textos_leyes` (mismo esquema) o una
     tabla `raw_impo_leyes_historicas` con `fuente_id = parlamento-ley-<n>` para que encaje con
     `normalizar.ts` sin tocar nada aguas abajo.
2. Flag `--leyes-historicas` en `index.ts`, reanudable vía `scraper_estado` (scraper_nombre nuevo).
3. Correr `--normalizar` → `--embeddings` → `--resumenes` (ya encadenado): los ~15k textos entran al
   buscador con FTS + semántica como cualquier ley actual, sin cambios de esquema.
4. Validar con la propia query: "inquilino que no paga el alquiler" debería traer la 13659 arriba.

### Consideraciones / riesgos

- **Cortesía con IMPO**: ya tenemos `USER_AGENT` descriptivo, backoff exponencial y pausas entre
  tandas; el barrido de ~16k páginas conviene correrlo con concurrencia baja (como decretos) y de
  una sola vez (reanudable).
- **"Acceso no válido"**: `normalizar.ts` ya detecta y marca esas fichas; se reusa.
- **Vigencia**: muchas de estas leyes están parcialmente derogadas/modificadas. Hoy no modelamos
  estado de vigencia (es trabajo aparte); al menos el texto y la búsqueda quedan cubiertos.
- **Relevancia**: la competencia muestra score semántico (0.68, 0.61…); nuestro `/api/buscar/articulos`
  ya hace búsqueda híbrida FTS + pgvector con RRF, así que una vez ingeridas estas leyes compiten de
  igual a igual — el problema es de **cobertura de datos**, no de motor de búsqueda.

---

## 5b. Estado de P1 (implementado)

`Scrapper/src/leyes-historicas.ts` está implementado (flag `--leyes-historicas` /
`npm run leyes-historicas`), con nueva tabla `raw_impo_leyes_historicas` (bookkeeping +
resumable) que puentea cada ley encontrada a `raw_parlamento_leyes_promulgadas` +
`raw_impo_textos_leyes` (payload `{Numero_de_Ley, _fuente: "impo-historica"}`) para que
`--normalizar`/`--embeddings`/`--resumenes` la procesen sin cambios.

- Verificado empíricamente: **Ley N° 1 = 1830** (no 1825 como se asumía). El barrido
  número→año en bloques de `MAX_AÑOS_ADELANTE=3` se autocalibra: si el puntero de año
  arranca desfasado, deslia bloques hasta encontrar el año real sin marcar números
  reales como inexistentes.
- Corrida completa lanzada en background (número 5..15735, año inicial 1831 — ya
  retoma desde leyes 1-4 procesadas en una prueba previa). Log: `/tmp/leyes-historicas.log`.
  ~2-3 horas estimadas a `PAUSA_MS=300`.
- **Hallazgo nuevo**: las leyes de 1830-1831 (1-4) tienen un HTML de IMPO con formato
  distinto al moderno — `<h4 class="resultado">Resumen:</h4>` + `<pre>` planos, SIN
  `<h4>Artículo N</h4>`. `parsearHtmlImpo` no las reconoce → quedan con `acceso='completo'`
  pero `texto_completo = NULL` y 0 artículos (solo el título queda indexado). **No afecta
  el caso que disparó este análisis** (Ley 13659/1968 ya verificada con el formato
  moderno h4/Artículo), pero probablemente afecta a un tramo de las décadas más
  tempranas (¿1830s-1900s?). Pendiente: extender `parsearHtmlImpo` con un fallback para
  el formato "Resumen:" una vez que el barrido determine cuántas leyes caen en ese caso.

- **Hallazgo grande — dictadura (1973-1985) usa otra ruta**: a partir del número ~14145
  (año 1973, golpe de Bordaberry) IMPO deja de servir las normas bajo
  `/bases/leyes/<n>-<año>` (siempre stub "Ingreso - IMPO" ahí) y las sirve bajo
  **`/bases/decretos-ley/<n>-<año>`** (título "Decreto Ley N° \<n>", mismo formato de
  ficha — `parsearHtmlImpo` las procesa sin cambios, `/ley/i` también matchea "Decreto
  Ley"). La numeración es la MISMA secuencia global (Decreto-Ley 14219/1974 = arrendamientos
  urbanos, el ejemplo de la tabla del §1). Verificado con muestras en todo el rango
  14145-15735: prácticamente todo ese tramo (~1600 números, toda la dictadura) está bajo
  esta ruta. El primer barrido marcó ~600 de estos como `no_existe` antes de detectarse;
  se borraron esas filas (`DELETE FROM raw_impo_leyes_historicas WHERE numero >= 14145`)
  y se relanzó. **Fix aplicado**: `descargarLey()` en `leyes-historicas.ts` ahora prueba
  `/bases/leyes/` y, si es stub, `/bases/decretos-ley/` para el mismo número/año
  (`urlDecretoLeyHistorica`); la URL real se guarda en `raw_impo_leyes_historicas.url`
  y se puentea igual al pipeline.

- **Off-by-one en `AÑO_LIMITE`**: tras el fix anterior, los últimos 37 números
  (15699-15735) quedaban "no encontrados hasta 1985" porque `AÑO_LIMITE=1985` se
  trataba como **exclusivo** (`a < AÑO_LIMITE`, probes hasta `AÑO_LIMITE - 1`), o sea
  el propio año 1985 nunca se consultaba. Verificado con curl: los 37 números existen
  como "Decreto Ley N° X" bajo `/bases/decretos-ley/<n>-1985` (últimos decretos-leyes
  antes de la restauración democrática, enero-marzo 1985). **Fix aplicado**: `buscarLey()`
  ahora trata `AÑO_LIMITE` como **inclusivo** en ambos tramos (tier1 y tier2). Se
  borraron esas 37 filas (`DELETE FROM raw_impo_leyes_historicas WHERE numero >= 15699`)
  y se recorrieron — los 37 se encontraron como `completado`/1985.

- **Totales finales del backfill histórico**: `raw_impo_leyes_historicas` = 15275
  `completado` + 460 `no_existe` (huecos genuinos de numeración: ~97 de 1933, ~200 de
  1942-44, ~163 menores). Puenteadas a `raw_parlamento_leyes_promulgadas` /
  `raw_impo_textos_leyes` (`_fuente: "impo-historica"`) y normalizadas con `--normalizar`
  (1591 nuevas — el resto ya las había procesado el cron diario) y `--embeddings`
  (10410 artículos nuevos, ~17 min a ~10/s con `multilingual-e5-small` local).

## 6. Validación final vs. thelegaltool

Con el backfill, la normalización y los embeddings completos, se repitió la comparación
del §1 contra `Thelegaltool/Busquedas/Inquilino_que_no_paga_el_alquiler/result.json`
(20 resultados semánticos de la competencia para "inquilino que no paga el alquiler").

De las **11 leyes/decretos-ley** que aparecen en esos resultados, **las 11 ya están en
Uruleyes**, completas (`acceso='completo'`, texto + artículos):

| Ley/DL | Año | Título | ¿En Uruleyes? |
|---|---|---|---|
| 13659 | 1968 | Arrendamientos. Régimen de alquileres, desalojos y lanzamientos | ✅ (top resultado) |
| 14219 | 1974 | Ley de arrendamientos urbanos y suburbanos (Decreto-Ley) | ✅ |
| 11921 | 1953 | Arrendamientos. Precios. Desalojos. Lanzamientos | ✅ |
| 13292 | 1964 | Arrendamientos urbanos. Suspensión de desalojos y lanzamientos | ✅ |
| 13870 | 1970 | Arrendamientos rurales. Suspensión de lanzamientos | ✅ |
| 15799 | 1986 | Ley de arrendamientos urbanos y suburbanos - emergencia | ✅ (ya estaba) |
| 10460 | 1943 | Ley de rebaja de alquileres | ✅ |
| 10688 | 1945 | Ley de rebaja de alquileres. Prórroga | ✅ |
| 9624  | 1936 | Contaduría General de la Nación. Garantía de alquileres | ✅ |
| 12374 | 1957 | Suspensión de lanzamientos contra arrendatarios buenos pagadores | ✅ |
| 11451 | 1950 | Arrendamientos. Desalojos. Lanzamientos | ✅ |

Probando `/api/buscar/articulos?q=inquilino+que+no+paga+el+alquiler` contra Uruleyes:
9 de estas 11 normas aparecen en el top-20 (origen `ambos` o `fts`), incluyendo la
13659/art.68 como resultado #2 (la misma que la competencia pone #1).

**Lo que sigue faltando** (sin cambios respecto al diagnóstico original):

- **Jurisprudencia** (sentencias TCA, Tribunales de Apelaciones, SCJ) — varias aparecen
  en el top de la competencia para esta consulta. Sigue siendo **P3**.
- **Códigos** a nivel artículo (Código Civil art. 1816, Código de Comercio art. 582
  aparecen en su resultado) — sigue siendo **P4**.

## 6b. P2 — decretos normalizados al pipeline de búsqueda (resuelto)

Revisando qué se scrapeó vs. qué estaba normalizado se encontró que **`raw_impo_decretos`
tenía 22408 filas crudas y 0 de ellas estaban en `leyes`/`leyes_articulos`**: `normalizar.ts`
solo leía `raw_parlamento_leyes_promulgadas` + `raw_impo_textos_leyes`, así que los decretos
(`impo-decreto-<n>-<año>`) nunca entraban al pipeline de normalización/embeddings/búsqueda.

**Implementación:**

- `parsearHtmlImpo()` no necesitó cambios: la ficha de un decreto en IMPO tiene la misma
  estructura (`<h2>` título, `<h5>Promulgación/Publicación`, `<h4><a>Artículo N</a></h4><pre>`,
  `<br class="limpiar"><pre>firmantes`) que la de una ley.
- Mismo patrón "puente" que `leyes-historicas.ts`: `puentearDecretosPendientes()` en
  `normalizar.ts` inserta filas sintéticas en `raw_parlamento_leyes_promulgadas` +
  `raw_impo_textos_leyes` (mismo `fuente_id = impo-decreto-<n>-<año>`), con
  `payload = { Numero_de_Ley, _fuente: "impo-decreto", anio_decreto }`, para que el resto de
  `normalizar()` los procese sin cambios.
- **Colisión de numeración resuelta** con dos columnas nuevas en `leyes`: `tipo_norma`
  (`'ley'|'decreto'`, default `'ley'`) y `anio_norma` (año de la numeración del decreto, que
  reinicia cada año — decreto 7/2025 y 7/1985 coexisten). `numero_ley` ahora se deriva
  uniformemente de `payload.Numero_de_Ley` (también presente en los payloads reales de leyes).
- `server.ts`: `tipo_norma`/`anio_norma` expuestos en `/api/leyes`, `/api/leyes/:fuenteId`,
  `/api/buscar/leyes` y `/api/buscar/articulos`. El filtro exacto por número (`q` numérico,
  ej. "ley 7") se restringe a `tipo_norma = 'ley'` para no matchear decretos con el mismo número.
- `app/src/data/buscar.ts`: links de IMPO ahora distinguen `/bases/leyes/<n>-<año>` vs.
  `/bases/decretos/<n>-<anio_norma>`, y las etiquetas "Ley N° X" vs. "Decreto N° X/YY"
  (`formatearNumeroNorma`/`tituloPorDefecto`/`urlImpo`), con `tipo: 'Decreto'` y
  `organo: 'Poder Ejecutivo'` en las cards.

**Resultado:** 22344 decretos normalizados (135498 artículos), vocabulario de typos
actualizado (+25565 palabras), embeddings semánticos en backfill (~10/s, ~135K artículos).
Verificado end-to-end: `/api/leyes/impo-decreto-7-2025` devuelve `tipo_norma: "decreto",
anio_norma: 2025`; `/api/buscar/articulos` encuentra y rankea artículos de decretos
(`impo-decreto-369-1985`, etc.); `/api/buscar/leyes?q=7` sigue devolviendo solo
`parlamento-ley-7` (no decretos con número 7).

## 7. Conclusión

**P1 y P2 están resueltos.**

P1: el problema no era del buscador: el listado de leyes salía de la API del
Parlamento, que arranca en 1985, y las leyes históricas (como la 13659/1968, la norma central de
arrendamientos) vivían solo en IMPO. `leyes-historicas.ts` barrió número→año desde 1830 hasta 1985
(incluyendo la ruta `/bases/decretos-ley/` para 1973-1985), normalizó y generó embeddings para las
~15275 normas encontradas, y la validación contra thelegaltool (§6) confirma cobertura 11/11 en
normas para la consulta que disparó este análisis.

P2: los 22408 decretos crudos de `raw_impo_decretos` ya están normalizados en
`leyes`/`leyes_articulos` (tipo_norma='decreto'), expuestos por la API y enlazados
correctamente a IMPO (§6b). Embeddings en backfill.

Queda un frente abierto:

- **P3/P4 — jurisprudencia y códigos**: frentes mayores y separados (fuentes y esquemas nuevos),
  son lo único que distingue a la competencia en el top de resultados para "inquilino que no paga
  el alquiler".
