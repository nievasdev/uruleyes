#!/usr/bin/env bash
#
# deploy.sh — build + up de un entorno del API, con smoke test.
#
# Uso:
#   ./deploy.sh prod         # git pull + build + canary + up -d + smoke test (con rollback automático)
#   ./deploy.sh prep         # ídem pero sin canary: build + up -d + smoke test simple
#   ./deploy.sh prep --down  # apaga y borra el contenedor de prep
#   ./deploy.sh prod --no-pull   # salta el git pull (deploy desde el working tree actual)
#
# Para prod, el flujo evita downtime/OOM por una imagen rota: se levanta un
# container canario en un puerto aparte, se lo somete a un smoke test completo
# (incluye forzar la carga del modelo de embeddings) y solo si pasa se
# reemplaza el container real. Si el re-smoke del container real falla y hay
# una imagen previa, se hace rollback automático a esa imagen.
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

# Nombre real de la imagen que produce compose: docker-compose.yml define
# `name: uruleyes-${ENV_NAME}` (proyecto) + el servicio se llama "api", así
# que compose etiqueta la imagen como <proyecto>-<servicio>.
IMAGEN="uruleyes-${ENTORNO}-api:latest"
PORT="$(grep -E '^PORT=' "$ENV_FILE" | cut -d= -f2)"
SECRET="$(grep -E '^CLIENT_SECRET=' "$ENV_FILE" | cut -d= -f2 || true)"
MEM_LIMIT="$(grep -E '^MEM_LIMIT=' "$ENV_FILE" | cut -d= -f2 || true)"
MEM_LIMIT="${MEM_LIMIT:-1g}"

# smoke_test <puerto> — health + búsqueda (esta última fuerza la carga del
# modelo de embeddings, que tarda, por eso tiene su propio loop de reintentos).
smoke_test() {
  local puerto="$1"
  local i

  echo "  · esperando /health en :$puerto ..."
  for i in $(seq 1 45); do
    if curl -fsS "http://localhost:${puerto}/health" >/dev/null 2>&1; then
      break
    fi
    if [[ "$i" -eq 45 ]]; then
      echo "  ✗ /health no respondió tras 90s" >&2
      return 1
    fi
    sleep 2
  done

  echo "  · esperando /api/buscar/leyes en :$puerto (carga el modelo de embeddings, puede tardar) ..."
  for i in $(seq 1 45); do
    local headers=()
    if [[ -n "$SECRET" ]]; then
      headers=(-H "X-Client-Secret: $SECRET")
    fi
    if curl -fsS "${headers[@]}" "http://localhost:${puerto}/api/buscar/leyes?q=canary&pageSize=1" >/dev/null 2>&1; then
      echo "  ✓ smoke test OK en :$puerto"
      return 0
    fi
    if [[ "$i" -eq 45 ]]; then
      echo "  ✗ /api/buscar/leyes no respondió tras 90s" >&2
      return 1
    fi
    sleep 2
  done
}

if [[ "$ENTORNO" == "prep" ]]; then
  # prep: flujo simple de siempre, sin canary (entorno a demanda, no crítico).
  echo "▶ Build + up (prep)..."
  docker compose --env-file "$ENV_FILE" up -d --build
  echo "▶ Smoke test en :$PORT ..."
  if smoke_test "$PORT"; then
    exit 0
  fi
  echo "✗ El API no respondió tras el deploy — revisá: docker compose --env-file $ENV_FILE logs" >&2
  exit 1
fi

# --- prod: build + canario + reemplazo, con rollback automático ---

IMAGEN_PREVIA="$(docker inspect "uruleyes-api-${ENTORNO}" --format '{{.Image}}' 2>/dev/null || true)"

echo "▶ Build ($ENTORNO)..."
docker compose --env-file "$ENV_FILE" build

cleanup_canario() {
  docker rm -f uruleyes-api-canary >/dev/null 2>&1 || true
}
trap cleanup_canario EXIT

echo "▶ Levantando canario en :4999 ..."
docker rm -f uruleyes-api-canary >/dev/null 2>&1 || true
# El canario va en la MISMA red de compose del entorno (subnet fija
# 172.2x.0.0/24): pg_hba y ufw autorizan Postgres por subnet de origen, así
# que en la bridge default (172.17.0.0/16) el canario no llegaría a la DB.
RED_COMPOSE="uruleyes-${ENTORNO}_api"
docker run -d --rm --name uruleyes-api-canary \
  --env-file "$ENV_FILE" \
  -e PORT=4999 \
  -p 127.0.0.1:4999:4999 \
  --network "$RED_COMPOSE" \
  --add-host host.docker.internal:host-gateway \
  --memory "$MEM_LIMIT" \
  "$IMAGEN" >/dev/null

if ! smoke_test 4999; then
  echo "✗ El canario falló el smoke test — prod queda intacto." >&2
  cleanup_canario
  trap - EXIT
  exit 1
fi

echo "✓ Canario OK, reemplazando $ENTORNO..."
cleanup_canario
trap - EXIT

docker compose --env-file "$ENV_FILE" up -d

echo "▶ Re-smoke de $ENTORNO en :$PORT ..."
if smoke_test "$PORT"; then
  echo "✓ $ENTORNO arriba y respondiendo en :$PORT"
  exit 0
fi

echo "✗ El re-smoke de $ENTORNO falló." >&2
if [[ -n "$IMAGEN_PREVIA" ]]; then
  echo "▶ Rollback automático a imagen previa ($IMAGEN_PREVIA)..." >&2
  docker tag "$IMAGEN_PREVIA" "$IMAGEN"
  docker compose --env-file "$ENV_FILE" up -d
  echo "✓ rollback automático a imagen previa aplicado" >&2
else
  echo "  (no hay imagen previa registrada, no se puede hacer rollback automático)" >&2
fi
exit 1
