# Runbook: backfill desatendido de jurisprudencia (BJN)

Procedimiento para correr en producción el backfill de ~100k sentencias desde la Base de
Jurisprudencia Nacional Pública (`--sentencias` + `--normalizar-sentencias` +
`--embeddings-sentencias`, ver `Scrapper/CLAUDE.md` sección 9b2/9b3). Dura ~2.5-4 días
corriendo sin supervisión — este documento describe los pasos, **no los ejecuta**;
correlos manualmente en el host, verificando cada etapa.

Piezas involucradas:
- `src/sentencias-bjn.ts` — circuit breaker (`MAX_MESES_ERROR_CONSECUTIVOS = 5`): si 5
  meses seguidos terminan en error, corta el proceso entero con exit code != 0 en vez de
  seguir golpeando la BJN con un fallo sistemático (form JSF cambiado, sesión rota,
  bloqueo del lado del Poder Judicial).
- `scripts/sentencias-backfill.sh` — orquestador: tanda tras tanda, scrapea → normaliza →
  embebe → manda mail, hasta que dos tandas seguidas no bajan fichas nuevas.
- `deploy/uruleyes-sentencias.service` — unidad systemd con límites de CPU/memoria/IO
  duros para que este pipeline secundario nunca pueda tumbar la API de búsqueda.

## Requisito duro

La API de búsqueda de normativa (Docker, en la misma máquina) **no puede morir** pase lo
que pase acá. Por eso la unidad systemd trae `MemoryMax=3G`/`MemoryHigh=2.5G` (sin esto,
el OOM killer del kernel elegiría víctima por tamaño de proceso — y el proceso más grande
de la máquina es Postgres, es decir: mataría la búsqueda) y `CPUQuota=200%`/`IOWeight=50`/
`Nice=10` (deja núcleos e I/O libres para la API bajo tráfico real). Ver los comentarios
del `.service` para el detalle de cada límite.

## Instalar y arrancar la unidad

```bash
sudo cp deploy/uruleyes-sentencias.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now uruleyes-sentencias.service
```

`enable --now` la deja corriendo YA y además la deja habilitada para arrancar sola en el
próximo boot del server (el backfill puede durar más que una sesión de uptime del
servidor entre reinicios de mantenimiento).

## Ver progreso

```bash
# Logs en vivo (con timestamps, journald los captura de stdout):
journalctl -u uruleyes-sentencias.service -f

# Últimas 200 líneas:
journalctl -u uruleyes-sentencias.service -n 200

# Estado del servicio (activo/fallado, último exit code):
systemctl status uruleyes-sentencias.service
```

Consultas SQL directas (útil para no esperar al próximo mail):

```sql
-- Fichas crudas bajadas vs en error:
SELECT estado, count(*) FROM raw_bjn_sentencias GROUP BY estado;

-- Sentencias normalizadas:
SELECT count(*) FROM sentencias;

-- Sentencias con embeddings (y cuántos chunks):
SELECT count(DISTINCT sentencia_id), count(*) FROM sentencias_chunks;

-- Meses procesados, agrupados por estado:
SELECT estado, count(*) FROM scraper_estado WHERE scraper_nombre = 'sentencias-bjn' GROUP BY estado;

-- Meses en error (para ver el patrón antes de reintentar):
SELECT año AS periodo, error_msg FROM scraper_estado
WHERE scraper_nombre = 'sentencias-bjn' AND estado = 'error'
ORDER BY periodo;
```

El mismo snapshot (con % del corpus y ETA) se puede pedir a mano en cualquier momento:

```bash
npx tsx src/index.ts --reporte-sentencias
```

## Frenar

```bash
sudo systemctl stop uruleyes-sentencias.service
```

`stop` no mata a mitad de una ficha de forma destructiva: en el peor caso se corta a
mitad de la tanda actual (scraping/normalización/embeddings), y como todo el pipeline es
resumible por diseño (fichas y meses tienen su propio estado `completado`/`error` en
`raw_bjn_sentencias`/`scraper_estado`; `--normalizar-sentencias` y `--embeddings-sentencias`
son incrementales), no se pierde trabajo ya persistido.

## Reanudar

```bash
sudo systemctl start uruleyes-sentencias.service
```

Reanudar es barato: el script vuelve a arrancar desde la tanda 1 de su propio conteo
interno, pero `--sentencias` internamente saltea meses ya `completado` (salvo el mes
actual y el anterior, que siempre se re-revisan porque el Depto. de Jurisprudencia carga
sentencias con semanas de retraso) y dentro de un mes saltea fichas cuyo `fuente_id` ya
está `completado` — así que no repite trabajo, solo retoma donde cortó. Lo mismo aplica a
`--normalizar-sentencias`/`--embeddings-sentencias` (incrementales por `WHERE ... IS
NULL`/keyset).

Si el lockfile (`/tmp/uruleyes-sentencias.lock`) quedó tomado por una corrida que no
liberó el lock de forma prolija (crash duro del proceso, no de systemd — systemd sí libera
el flock al matar el proceso), un `flock -n` fallido en la próxima corrida ya lo reporta
con un mensaje claro; no hace falta borrar nada a mano, un reboot o el fin del proceso
zombie libera el lock solo.

## Qué significa cada mail

Cada mail (asunto `Uruleyes · Jurisprudencia — N bajadas, M normalizadas (P% del
corpus)`) es una FOTO del estado acumulado en ese momento, no un delta de la tanda — se
manda después de cada tanda del orquestador (scraping + normalización + embeddings), así
que llegan varios mails por día mientras el backfill corre. El cuerpo trae:

- **Fichas bajadas**: cuántas fichas crudas de `raw_bjn_sentencias` están `completado`
  (y cuántas en `error`, si hay).
- **Sentencias normalizadas**: cuántas filas hay en `sentencias` (debería ir muy cerca de
  "fichas bajadas" — un gap grande ahí es señal de que `--normalizar-sentencias` se está
  atrasando o fallando).
- **Sentencias con embeddings**: cuántas sentencias distintas tienen al menos un chunk
  embebido, y cuántos chunks en total.
- **Meses procesados**: cuántos de los ~500 meses del rango 1985-hoy están `completado`
  vs en `error` en `scraper_estado`.

Un mail final distinto (mismo formato, pero disparado tras el corte de "dos tandas
seguidas sin fichas nuevas") marca el fin del backfill — en ese punto ya no hace falta
tener el servicio corriendo; se puede `disable` sin culpa.

## Si llega un mail de aborto por circuit breaker

Un mail de reporte seguido de que el `journalctl`/`systemctl status` muestre el servicio
en estado fallado (y, tras `RestartSec=300`, reintentando) es la señal del circuit
breaker: 5 meses SEGUIDOS terminaron en error (`MAX_MESES_ERROR_CONSECUTIVOS` en
`sentencias-bjn.ts`). Esto casi seguro significa que algo sistemático se rompió del lado
de la BJN, no un bache puntual de red. Pasos:

1. `journalctl -u uruleyes-sentencias.service -n 300` — ver el mensaje de error exacto
   que trae el circuit breaker (incluye cuántos meses seguidos fallaron y el último
   error).
2. `SELECT año, error_msg FROM scraper_estado WHERE scraper_nombre='sentencias-bjn' AND
   estado='error' ORDER BY año DESC LIMIT 10;` — mirar el patrón de los `error_msg` de los
   últimos meses.
3. Sospechosos típicos (ver los GOTCHAS documentados en `sentencias-bjn.ts`): la BJN
   cambió un `j_id` del form JSF (el `postAjax`/`buscarMes` quedarían rotos), cambió el
   manejo de sesión/ViewState, o empezó a bloquear/ratelimitar el `USER_AGENT` o la IP del
   server.
4. Probar un mes suelto a mano para confirmar el diagnóstico sin relanzar el backfill
   entero:
   ```bash
   npx tsx src/index.ts --sentencias --solo-mes=2024-06 --limite=5
   ```
5. Una vez arreglado el fallo real (parser, sesión, lo que sea), systemd ya va a
   reintentar solo por `Restart=on-failure` — no hace falta reiniciar el servicio a mano
   salvo que se quiera forzar el reintento antes del `RestartSec=300`:
   ```bash
   sudo systemctl restart uruleyes-sentencias.service
   ```
6. Si el fallo NO se puede diagnosticar rápido, `sudo systemctl stop
   uruleyes-sentencias.service` y dejarlo frenado — es seguro, todo lo bajado hasta ahí
   queda persistido y reanudar más adelante no repite trabajo (ver sección "Reanudar").
