#!/usr/bin/env bash
#
# sentencias-backfill.sh — orquestador DESATENDIDO del backfill de
# jurisprudencia (~100k sentencias, ~2.5-3 días corriendo). Encadena, tanda
# tras tanda, scraping (--sentencias) → normalización → embeddings → mail
# de progreso, hasta que dos tandas seguidas no bajan fichas nuevas.
#
# Uso:  scripts/sentencias-backfill.sh
# Variables de entorno (todas opcionales, con default sensato):
#   TANDA       fichas por vuelta de --sentencias (default 10000)
#   MAX_TANDAS  tope de vueltas, por si un bug lo dejara en loop (default 200)
#
# Pensado para correr como servicio systemd (ver deploy/uruleyes-sentencias.
# service) con Restart=on-failure: si el circuit breaker de sentencias-bjn.ts
# aborta (exit code != 0), este script también sale con error y systemd lo
# reintenta más tarde — no hace falta ningún watchdog aparte.
#
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

TANDA="${TANDA:-10000}"
MAX_TANDAS="${MAX_TANDAS:-200}"
LOCKFILE="/tmp/uruleyes-sentencias.lock"

log() {
  echo "[$(date '+%Y-%m-%d %H:%M:%S %Z')] $*"
}

# ── Lock: crítico. systemd puede reiniciar el servicio (Restart=on-failure)
# y el usuario puede lanzar el script a mano — sin este lock, dos corridas
# simultáneas pisarían la misma sesión Seam (secuencial por diseño) y
# duplicarían carga contra la BJN. `-n` (no bloqueante): si ya hay una
# corrida, salimos YA con mensaje claro en vez de esperar.
exec 9>"$LOCKFILE"
if ! flock -n 9; then
  log "✗ Ya hay una corrida de sentencias-backfill.sh en curso (lock $LOCKFILE). Salgo sin hacer nada."
  exit 1
fi

# ── DATABASE_URL desde el .env del backend, para poder consultar con psql
# sin duplicar credenciales en este script.
ENV_FILE=".env"
if [ ! -f "$ENV_FILE" ]; then
  log "✗ No encuentro $ENV_FILE (correr desde la raíz del repo, o ajustar el cd de arriba)."
  exit 1
fi
# Se sacan las comillas envolventes si las hubiera: en .env el valor puede
# ir con o sin comillas, y psql recibiría las comillas como parte del DSN.
DATABASE_URL="$(grep -E '^DATABASE_URL=' "$ENV_FILE" | head -1 | cut -d= -f2-)"
DATABASE_URL="${DATABASE_URL%\"}"; DATABASE_URL="${DATABASE_URL#\"}"
DATABASE_URL="${DATABASE_URL%\'}"; DATABASE_URL="${DATABASE_URL#\'}"
if [ -z "$DATABASE_URL" ]; then
  log "✗ DATABASE_URL no está definida en $ENV_FILE."
  exit 1
fi

contar_raw() {
  local n
  n="$(psql "$DATABASE_URL" -tAc "SELECT count(*) FROM raw_bjn_sentencias" 2>/dev/null | tr -d '[:space:]')"
  # Vacío = la tabla todavía no existe (primera corrida: las migraciones las
  # crea el propio --sentencias, que corre DESPUÉS de este conteo) o psql
  # falló. Devolver 0 en vez de vacío es importante: la comparación numérica
  # del corte revienta con un string vacío, y como `set -e` no aplica dentro
  # de un `if`, el error pasaría desapercibido y el loop NUNCA detectaría que
  # el backfill terminó. Si de verdad no hay conectividad con la base, el
  # --sentencias de la línea siguiente falla y el script corta ahí, ruidoso.
  echo "${n:-0}"
}

log "▶ Arrancando backfill de jurisprudencia. TANDA=$TANDA MAX_TANDAS=$MAX_TANDAS"

tandas_vacias=0
tanda_actual=0

while [ "$tanda_actual" -lt "$MAX_TANDAS" ]; do
  tanda_actual=$((tanda_actual + 1))
  log "── Tanda $tanda_actual/$MAX_TANDAS ──"

  antes="$(contar_raw)"
  log "  raw_bjn_sentencias antes: $antes"

  # (b) Scraping: hasta $TANDA fichas nuevas en esta vuelta.
  if ! npx tsx src/ingesta/index.ts --sentencias "--limite=$TANDA"; then
    # (c) Exit code != 0 = circuit breaker (o algo grave, ver sentencias-bjn.ts
    # debeAbortarPorErrores) — no seguimos normalizando/embediendo sobre un
    # scraping que se cortó mal. Mandamos el reporte igual (el estado
    # acumulado hasta ahora sirve) y salimos con error para que systemd
    # marque el servicio como fallado y espere el RestartSec configurado
    # en vez de reintentar en caliente contra lo que sea que se rompió.
    log "  ✗ --sentencias terminó con error (probable circuit breaker). Mando reporte y corto."
    npx tsx src/ingesta/index.ts --reporte-sentencias || true
    exit 1
  fi

  # (d)(e) Normalizar lo bajado y embeber lo normalizado.
  npx tsx src/ingesta/index.ts --normalizar-sentencias
  npx tsx src/ingesta/index.ts --embeddings-sentencias

  # (f) Reporte de progreso — el usuario no está mirando esto, el mail es
  # la única ventana que tiene sobre un proceso de días.
  npx tsx src/ingesta/index.ts --reporte-sentencias || true

  despues="$(contar_raw)"
  log "  raw_bjn_sentencias después: $despues"

  if [ "$despues" -eq "$antes" ]; then
    tandas_vacias=$((tandas_vacias + 1))
    log "  ⚠ Tanda sin fichas nuevas ($tandas_vacias consecutiva(s))."
  else
    tandas_vacias=0
  fi

  # ── Corte: DOS tandas consecutivas con delta 0, no una sola. Una tanda
  # vacía sola no es señal confiable de "terminó el corpus": también da
  # cero si ese mes puntual quedó en error (reintento en la próxima
  # corrida) o hubo un hueco de red — casos que se resuelven solos en la
  # tanda siguiente. Dos seguidas en cero sí es una señal fuerte de que ya
  # no queda nada nuevo para bajar.
  if [ "$tandas_vacias" -ge 2 ]; then
    log "✓ Dos tandas consecutivas sin fichas nuevas: backfill terminado."
    npx tsx src/ingesta/index.ts --reporte-sentencias || true
    exit 0
  fi
done

log "⚠ Se alcanzó MAX_TANDAS=$MAX_TANDAS sin que el backfill se diera por terminado. Revisar manualmente."
exit 1
