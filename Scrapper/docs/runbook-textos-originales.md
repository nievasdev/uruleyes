# Runbook: rollout de "textos originales" en producción

Procedimiento para llevar a producción el relleno de artículos "(*)" (derogados/
sustituidos) con su texto original. Este documento describe los pasos — **no los
ejecuta**; correlos manualmente en el host de producción, en orden, verificando cada
etapa antes de pasar a la siguiente.

Contexto: ~31.040 artículos "(*)" en ~6.082 normas (1.940 leyes + 4.142 decretos);
~2.160 normas con TODOS sus artículos vacíos; ~20.687 artículos con nota "TEXTO
ORIGINAL" recuperable (números medidos en la DB local, julio 2026 — pueden variar
levemente para cuando se ejecute esto).

## (a) Deploy del código

Deployar esta rama (mergeada a `main`) como cualquier otro cambio — ver `deploy.sh` /
`docker-compose.yml`. Las migraciones (`raw_impo_textos_originales`,
`leyes_articulos.origen_texto`) corren solas al arrancar el contenedor
(`ejecutarMigraciones()` en `server.ts`), no hace falta ningún paso manual de DB.

## (b) `--textos-originales` en el host

```bash
npx tsx src/index.ts --textos-originales
```

Baja ~3.7k documentos originales (deduplicados a nivel de documento) con
`CONCURRENCIA = 3` y una pausa de 500ms entre requests — a ese ritmo, un puñado de
horas. Esta etapa **solo hace INSERT en la tabla nueva** `raw_impo_textos_originales`:
no toca `leyes` ni `leyes_articulos`, así que **cero impacto en las búsquedas de
clientes** mientras corre. Es resumible (estados `completado`/`error`
auto-reparables): si se corta, volver a correr el mismo comando retoma donde quedó.

Verificar al terminar:

```sql
SELECT estado, count(*) FROM raw_impo_textos_originales GROUP BY estado;
```

Si hay muchos `error`, revisar `error_msg` antes de seguir — puede ser un problema de
red transitorio (se reintenta solo en la próxima corrida) o un patrón sistemático que
valga la pena investigar primero.

## (c) `--normalizar --solo-vacios` en la ventana nocturna

```bash
npx tsx src/index.ts --normalizar --solo-vacios
```

Acota el reprocesamiento a las ~6k normas con algún artículo "(*)" — **no** a las ~42k
normas del corpus completo. Esto importa porque el DELETE+INSERT de `leyes_articulos`
por norma anula el `embedding` de sus artículos (columna `vector(384)`); acotar el
daño a las normas afectadas evita tener que re-embeder todo el corpus. Cada norma se
procesa en su propia transacción corta (mismo patrón que `--normalizar` de siempre),
así que no bloquea el resto de las escrituras. Correr en la ventana nocturna (misma
franja que usa `--resumenes` con Ollama, para no competir por CPU con tráfico diurno).

Tras esta etapa, los artículos rellenados quedan con `embedding IS NULL` (fueron
borrados y reinsertados) — el siguiente paso los rellena.

## (d) `--embeddings` para rellenar los vectores

```bash
nice npx tsx src/index.ts --embeddings
```

Resumible (solo procesa artículos con `embedding IS NULL`); correr con `nice` para no
competir por CPU con la API. Puede correr en varias tandas si hace falta.

## (e) Invalidar resúmenes de las normas que estaban 100% vacías

Las ~2.160 normas cuyos artículos eran *todos* "(*)" tenían un resumen (Gemini) generado
sobre texto vacío/inútil — hay que invalidarlo para que el cron nocturno de
`--resumenes` las re-resuma con el texto ya relleno:

```sql
UPDATE leyes SET resumen = NULL
WHERE fuente_id IN (
  SELECT fuente_id FROM leyes_articulos
  GROUP BY fuente_id
  HAVING bool_and(origen_texto = 'original')
);
```

El cron nocturno (`--resumenes`, ver `Scrapper/CLAUDE.md` sección 11) recoge
automáticamente las normas con `resumen IS NULL`, así que no hace falta ningún paso
manual más allá de este UPDATE.

## (f) Nota sobre el merge de `fix/estado-vigencia`

Esta rama parte de `fix/estado-vigencia` (no de `main`), que trae un `--normalizar
--full` planificado para poblar `vigencia`/`derogada_por` en todo el corpus. Si ese
`--full` se corre **después** de mergear esta feature, ya va a rellenar los "(*)" de
una sola pasada (asumiendo que ese `--full` también re-embede todo el corpus, ya que
un `--full` reprocesa — y por lo tanto anula los embeddings de — las 42k normas, no
solo las 6k afectadas acá). En ese caso, correr **`--textos-originales` ANTES** del
`--normalizar --full` planificado, para que ese full ya encuentre los documentos
originales disponibles y rellene los "(*)" en la misma corrida — evita tener que hacer
después un `--normalizar --solo-vacios` aparte. Si el `--full` de vigencia ya se corrió
sin `--textos-originales` previo, seguir este runbook igual: `--solo-vacios` va a
recoger los "(*)" que quedaron pendientes sin re-tocar el resto del corpus.
