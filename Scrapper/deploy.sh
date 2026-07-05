#!/usr/bin/env bash
#
# deploy.sh — build + up de un entorno del API, con smoke test.
#
# Uso:
#   ./deploy.sh prod         # git pull + build + up -d + smoke test
#   ./deploy.sh prep         # ídem, para el entorno prep (a demanda)
#   ./deploy.sh prep --down  # apaga y borra el contenedor de prep
#   ./deploy.sh prod --no-pull   # salta el git pull (deploy desde el working tree actual)
#
set -euo pipefail

RAIZ="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$RAIZ"

ENTORNO="${1:-}"
if [[ "$ENTORNO" != "prod" && "$ENTORNO" != "prep" ]]; then
  echo "Uso: $0 {prod|prep} [--down|--no-pull]" >&2
  exit 2
fi
shift

ENV_FILE=".env.${ENTORNO}"
if [[ ! -f "$ENV_FILE" ]]; then
  echo "Falta $ENV_FILE" >&2
  exit 1
fi

if [[ "${1:-}" == "--down" ]]; then
  echo "▶ Apagando $ENTORNO..."
  docker compose --env-file "$ENV_FILE" down
  exit 0
fi

if [[ "${1:-}" != "--no-pull" ]]; then
  echo "▶ git pull..."
  git -C "$RAIZ/.." pull --ff-only
fi

echo "▶ Build + up ($ENTORNO)..."
docker compose --env-file "$ENV_FILE" up -d --build

PORT="$(grep -E '^PORT=' "$ENV_FILE" | cut -d= -f2)"
echo "▶ Smoke test en :$PORT ..."
for i in $(seq 1 15); do
  if curl -fsS "http://localhost:${PORT}/health" >/dev/null 2>&1; then
    echo "✓ $ENTORNO arriba y respondiendo en :$PORT"
    exit 0
  fi
  sleep 2
done

echo "✗ El API no respondió /health tras 30s — revisá: docker compose --env-file $ENV_FILE logs" >&2
exit 1
