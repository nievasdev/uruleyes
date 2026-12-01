#!/usr/bin/env bash
#
# con-pg-efimero.sh — levanta un PostgreSQL DESCARTABLE (cluster propio, sin
# privilegios ni Docker), exporta TEST_DATABASE_URL apuntando a él, corre el
# comando que se le pase, y SIEMPRE limpia al salir (trap EXIT).
#
# Uso:  bash scripts/con-pg-efimero.sh <comando...>
# Ej.:  bash scripts/con-pg-efimero.sh npm run test:integracion
#
# El usuario del SO es superusuario de este cluster efímero, así que las
# migraciones pueden crear extensiones (unaccent, pg_trgm, vector, …).
#
set -euo pipefail

[ "$#" -ge 1 ] || { echo "uso: con-pg-efimero.sh <comando...>"; exit 2; }

# Debian/Ubuntu install the server binaries (initdb, pg_ctl) outside the PATH,
# under /usr/lib/postgresql/<version>/bin. Use the newest one if needed.
if ! command -v initdb >/dev/null; then
  BIN_PG="$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -n 1)"
  [ -n "$BIN_PG" ] && export PATH="$BIN_PG:$PATH"
fi
command -v initdb >/dev/null || { echo "✗ initdb no está en el PATH (instalá postgresql)"; exit 1; }

DATADIR="$(mktemp -d "${TMPDIR:-/tmp}/uruleyes-pg.XXXXXX")"
USUARIO="$(id -un)"
DB="uruleyes_test"

limpiar() {
  pg_ctl -D "$DATADIR" -m immediate stop >/dev/null 2>&1 || true
  rm -rf "$DATADIR"
}
trap limpiar EXIT

# Puerto libre (fallback a uno alto pseudoaleatorio si no hay python3).
PUERTO="$(python3 -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1]);s.close()' 2>/dev/null || true)"
[ -n "$PUERTO" ] || PUERTO=$(( (RANDOM % 5000) + 50000 ))

echo "▶ Postgres efímero en $DATADIR (puerto $PUERTO)…"
initdb -D "$DATADIR" -A trust -U "$USUARIO" --no-sync >/dev/null
{
  echo "listen_addresses = 'localhost'"
  echo "port = $PUERTO"
  echo "unix_socket_directories = '$DATADIR'"
  echo "fsync = off"
  echo "synchronous_commit = off"
} >> "$DATADIR/postgresql.conf"

pg_ctl -D "$DATADIR" -w -l "$DATADIR/server.log" start >/dev/null
createdb -h localhost -p "$PUERTO" "$DB"

export TEST_DATABASE_URL="postgresql://$USUARIO@localhost:$PUERTO/$DB"
echo "▶ TEST_DATABASE_URL lista — corriendo: $*"
"$@"
