# Runbook: harness A/B de `fragmento` (rama fix/fragmento-articulo)

Compara, sobre consultas reales, el `fragmento` (snippet resaltado) que devuelve
`/api/buscar/leyes` en la rama actual contra el que devuelve `origin/main` — para verificar que
el cambio de "el fragmento sale del artículo que matchea, no del prefijo de la ley" (ver
`src/server.ts`, `crearHandlerBuscarLeyes` / `detallesLeyes`) resalta el término (`<b>`) en más
resultados sin empeorar ninguna consulta. Es display-only: no toca el ranking. La latencia se
verifica aparte — ver "La latencia NO se mide con este harness" más abajo.

## Para qué sirve

Antes del fix, normas grandes (artículos de miles/cientos de miles de chars, p. ej. el art. 5 de
la ley 15684) devolvían un fragmento sin resaltar porque el match caía más allá del prefijo de
8000 chars que se le pasaba a `ts_headline`. El fix busca el artículo que matchea vía
`LEFT JOIN LATERAL` contra `leyes_articulos` en vez de usar el prefijo de la ley. Este harness
mide el impacto real sobre consultas conocidas de ese problema (`src/eval/consultas-fragmento.ts`).

## Cómo correrlo

```bash
npm run eval:fragmento
```

Internamente corre `scripts/ab-fragmento.sh`, que:

1. Verifica que `psql` esté disponible y que la base local `uruleyes_codigos` sea accesible.
2. Lee `ADMIN_KEY` del entorno o de `~/uruleyes-admin-key.txt`.
3. Crea un worktree temporal de `origin/main` (`git worktree add`).
4. Levanta dos servers (`npx tsx src/server.ts`): puerto 4001 desde el checkout actual (la rama)
   y 4002 desde el worktree (`origin/main`), los dos apuntando a `uruleyes_codigos`.
5. Espera a que ambos respondan `/health`.
6. Corre `scripts/eval-fragmento.ts` contra los dos y propaga su exit code.
7. Limpia siempre (mata los servers, borra el worktree) vía `trap`.

## Por qué `uruleyes_codigos` y no `uruleyes`

`uruleyes_codigos` es la réplica local del corpus de producción, incluidos los 14 códigos
(Civil, Penal, CGP, etc.) — la base de desarrollo `uruleyes` NO los tiene. Las consultas del set
(art. 227/44 del Código Civil) necesitan ese corpus para tener sentido.

## Qué significa cada número

- **resaltados/considerados por consulta**: de los primeros `EVAL_TOP_K` (default 5) resultados,
  cuántos traen `<b>` en su `fragmento`.
- **conArticulo**: cuántos de esos resultados salieron de un artículo (`articulo` no nulo) en vez
  de degradar al prefijo de la ley.
- **Comparación A/B**: por cada consulta, si el lado A (la rama) resaltó más, menos o igual que
  el lado B (`origin/main`) — `mejoró` / `empeoró` / `igual`.
- **orden**: `= igual` si los dos lados devolvieron los mismos `fuente_id` en el mismo orden,
  `✗ CAMBIÓ` si no. El harness lo VERIFICA en vez de asumirlo: el cambio de `fragmento` se diseñó
  para ser display-only (no toca el ranking), pero si el orden cambiara, A y B estarían mostrando
  fragmentos de resultados *distintos* en cada posición y comparar "resaltó más/menos" dejaría de
  tener sentido — por eso `resaltadosA`/`resaltadosB` se comparan por posición del top-K
  únicamente si `orden` da igual; si cambió, el harness sale con exit 4 antes de reportar
  mejoró/empeoró (ver criterio de aceptación abajo).
## La latencia NO se mide con este harness

Se intentó medir la latencia levantando los dos servers (A en 4001, B en 4002) y cronometrando
requests contra cada uno, y no sirve: cada server sostiene ~2,4 GB de RSS por las arenas de
onnxruntime del pool de embeddings (comportamiento documentado en `CLAUDE.md` — la arena se
asigna por combinación `(batch_size, seq_len)` y no se libera), y los dos juntos compiten por la
memoria de la máquina. Se observó que los roles se daban vuelta a mitad de corrida
(A=300ms/B=150ms → A=40ms/B=400ms): el número medía qué proceso tenía la RAM en ese momento, no
el costo del SQL.

Medir latencia puntualmente se hace ad-hoc con `psql` contra `uruleyes_codigos` y
`EXPLAIN (ANALYZE, TIMING OFF)` sobre cada formulación del SQL de `detallesLeyes`
(`crearHandlerBuscarLeyes`, `src/server.ts`) — copiada de ahí en el momento, nunca a mano de
antemano (un script separado que copia el SQL de prod a mano queda desactualizado apenas se
mergea un fix). Descartá la primera iteración (en frío la variante con `LEFT JOIN LATERAL` paga
~4,5x) y alterná el orden de las dos variantes entre corridas para no favorecer sistemáticamente
a la que corre segunda (páginas TOAST / shared buffers ya calientes).

## Criterio de aceptación

**Ninguna consulta empeoró** — no el promedio ni el porcentaje total. Si alguna consulta resaltó
menos en la rama que en `origin/main`, el script imprime una advertencia y sale con **exit code
1**: eso es la señal de "no deployar sin revisar". Exit code 0 = verde = se puede deployar.

Antes de ese chequeo, el harness verifica el orden: si `distintoOrden > 0` (algún `orden` dio
`✗ CAMBIÓ`), sale con **exit code 4** SIN llegar a evaluar mejoró/empeoró — el ranking cambió
entre A y B, así que la comparación de fragmentos ya no es válida (se estarían comparando
resultados distintos). Un 4 es más urgente que un 1: significa que el cambio dejó de ser
display-only.

Los otros códigos NO son "verde" ni "hubo regresiones", son "no sabemos": **2** = no se pudo
preparar el entorno (falta `psql`, la base, la ref `origin/main`), **3** = el harness arrancó
pero no concluyó (un server que no levantó, un 429, un error de red). Si ves un 2 o un 3,
arreglá eso y volvé a correr — no lo leas como resultado.

## Gotcha del `.env`

`src/db.ts` busca el `.env` en `Scrapper/.env` (relativo al cwd, vía `dotenv.config()`). El
worktree de `origin/main` NO tiene ese `.env` con el `DATABASE_URL` correcto, así que
`ab-fragmento.sh` le pasa `DATABASE_URL` explícito a los dos servers en vez de confiar en que lo
levanten solos — si algún día se corre `eval-fragmento.ts` a mano contra servers propios, hay que
hacer lo mismo o el server puede terminar apuntando a otra base.

## De dónde sale el set de consultas

`src/eval/consultas-fragmento.ts` son 28: las **25 más usadas de `busquedas_log` de producción**
(extraídas 2026-08-09, ventana 2026-07-16 → 2026-08-09, endpoint `leyes`) más las **3 del libreto
del video**, que no son tráfico real pero son el caso que motivó el fix.

El criterio de las 25: quedarse solo con las que tuvieron **3 o más `ip_hash` distintos**. Varios
usuarios distintos = tráfico real; las que tienen 1-2 usuarios y muchas repeticiones son casi
siempre testing nuestro (`canary`, `educacion` de la verificación de Track B, `notoria posecion`
del día que se probó este mismo fix). Se descartó a mano `hola`, que pasaba el filtro pero no es
una consulta legal.

Se usa el `q` **crudo** más frecuente de cada grupo, no el `q_normalizada`: este último reordena
los tokens alfabéticamente ("alquiler inquilino paga") y no es lo que escribió nadie.

Para regenerarlo, desde la máquina local con tailscale levantado (`URULEYES_SSH` = `usuario@host`
del server):

```bash
tailscale ssh "$URULEYES_SSH" "psql -d uruleyes -A -F'|' -c \"
  SELECT q_normalizada, count(*) AS veces, count(DISTINCT ip_hash) AS usuarios
  FROM busquedas_log WHERE endpoint='leyes' AND q_normalizada <> ''
  GROUP BY 1 HAVING count(DISTINCT ip_hash) >= 3 ORDER BY 3 DESC, 2 DESC;\""
```

## Avisos pendientes (verificados, no arreglar acá)

- **Cuando se mergee `feat/ranking-titulo-modificatorias`**, este harness deja de servir contra
  `origin/main` tal cual: (a) esa rama cambia el ORDEN de resultados, así que el script sale con
  **exit 4** antes de llegar a evaluar mejoró/empeoró; (b) aun arreglando la base de comparación
  (por ejemplo comparando contra el commit previo al merge de esa rama en vez de `origin/main`),
  la métrica de este harness (contar `<b>` en el fragmento) puntúa la regla de promoción por
  título como **REGRESIÓN por construcción** — cuando la norma se promueve por título, el
  fragmento sale del prefijo de la ley (a menudo sin resaltar, ver ARREGLO 3 del code review de
  `fix/fragmento-articulo`), y eso es exactamente el comportamiento deseado, no una regresión de
  verdad. Riesgo concreto: ver el portón rojo (exit 1 o 4) y revertir código bueno sin mirar qué
  cambió.
- **Hoy la regla de promoción por título es código INERTE en esta rama**, medido con el propio
  harness: `codigo civil` da 1/2 vs 0/2 y `Código penal` da 0/2 en ambos lados (A y B), porque en
  `origin/main` los códigos no rankean en el top-5 para esas queries — el harness solo compara
  fragmentos de resultados que YA aparecen en ambos lados, así que si la norma promovible ni
  siquiera entra al top-5 la regla nunca se ejercita ahí. Su única cobertura hoy son los tests de
  integración (`api.int.test.ts`, suite "fragmento sobre el artículo que matchea", normas H/I).
```
