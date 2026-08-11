#!/usr/bin/env bash
#
# ab-fragmento.sh — orquesta el harness A/B de `fragmento` (rama
# fix/fragmento-articulo vs origin/main): levanta DOS servers de la API
# (uno desde el checkout actual, otro desde un worktree de origin/main),
# los apunta a la misma base local (uruleyes_codigos, la réplica local del
# corpus de prod — uruleyes NO tiene los 14 códigos) y corre
# scripts/eval-fragmento.ts contra los dos.
#
# Uso:  bash scripts/ab-fragmento.sh   (o: npm run eval:fragmento)
#
# Variables de entorno:
#   ADMIN_KEY    clave del canal interno /api/admin/* (si falta, se lee de
#                ~/uruleyes-admin-key.txt)
#   PUERTO_A     puerto del lado A / rama actual (default 4001)
#   PUERTO_B     puerto del lado B / origin/main (default 4002)
#
# Exit codes: 0 = ninguna consulta empeoró (verde = se puede deployar);
# 1 = hubo regresiones; 2 = no se pudo ni preparar el entorno (falta psql, la
# DB, la ref origin/main); 3 = el harness arrancó pero no concluyó (un server
# que no levanta, un 429, un error de red) — NO es concluyente en ningún sentido;
# 4 = el ranking cambió entre A y B — la comparación de fragmentos no es válida.
#
set -euo pipefail

RAIZ="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"   # Scrapper/
RAIZ_REPO="$(cd "$RAIZ/.." && pwd)"                       # raíz del repo (workspace npm)
cd "$RAIZ"

ROJO=$'\e[31m'; VERDE=$'\e[32m'; AMAR=$'\e[33m'; AZUL=$'\e[36m'; FIN=$'\e[0m'

PUERTO_A="${PUERTO_A:-4001}"
PUERTO_B="${PUERTO_B:-4002}"
DB_LOCAL="uruleyes_codigos"
DATABASE_URL_AB="postgresql://$(id -un)@localhost:5432/${DB_LOCAL}"

# ── prerrequisitos ──────────────────────────────────────────────────────────
printf '%s▶ Verificando prerrequisitos…%s\n' "$AZUL" "$FIN"

command -v psql >/dev/null 2>&1 || {
  printf '%s✗ No está psql en el PATH (instalá postgresql-client).%s\n' "$ROJO" "$FIN"
  exit 2
}

if ! psql "$DATABASE_URL_AB" -c '\q' >/dev/null 2>&1; then
  printf '%s✗ No se pudo conectar a %s (%s).%s\n' "$ROJO" "$DB_LOCAL" "$DATABASE_URL_AB" "$FIN"
  printf '  %s es la réplica local del corpus de prod (incluye los 14 códigos); es la\n' "$DB_LOCAL"
  printf '  que hay que usar para este harness — la base "uruleyes" de desarrollo no los tiene.\n'
  exit 2
fi

for puerto in "$PUERTO_A" "$PUERTO_B"; do
  if curl -sf "http://127.0.0.1:${puerto}/health" >/dev/null 2>&1; then
    printf '%s✗ El puerto :%s ya está ocupado por otro server. Bajalo (o cambiá PUERTO_A/PUERTO_B) antes de correr el harness.%s\n' "$ROJO" "$puerto" "$FIN"
    exit 2
  fi
done

if [ -z "${ADMIN_KEY:-}" ]; then
  if [ -f "$HOME/uruleyes-admin-key.txt" ]; then
    ADMIN_KEY="$(cat "$HOME/uruleyes-admin-key.txt")"
  else
    printf '%s✗ Falta ADMIN_KEY (ni en el entorno ni en ~/uruleyes-admin-key.txt).%s\n' "$ROJO" "$FIN"
    exit 2
  fi
fi
export ADMIN_KEY

# ── worktree de origin/main ─────────────────────────────────────────────────
TMP_WORKTREE="$(mktemp -d "${TMPDIR:-/tmp}/ab-fragmento-main.XXXXXX")"
PID_A=""
PID_B=""

# PID_A/PID_B son el PID del SUBSHELL que lanza `npx tsx src/server.ts`, no el del proceso
# node real (npx → tsx → node): `kill "$PID_A"` mata el subshell pero puede no llegarle al
# hijo, dejando el server real huérfano ocupando su puerto con ~2,4 GB de RSS — y la corrida
# siguiente muere con exit 2 por "puerto ocupado". Con `set -m` cada `&` arranca su propio
# grupo de procesos (el PID del subshell = el PGID del grupo), así que `kill -- -$PID` mata
# TODO el grupo (subshell + npx + tsx + node) de una.
set -m
limpiar() {
  printf '\n%s▶ Limpiando…%s\n' "$AZUL" "$FIN"
  [ -n "$PID_A" ] && kill -- "-$PID_A" >/dev/null 2>&1 || true
  [ -n "$PID_B" ] && kill -- "-$PID_B" >/dev/null 2>&1 || true
  wait "$PID_A" "$PID_B" 2>/dev/null || true
  git -C "$RAIZ" worktree remove --force "$TMP_WORKTREE" >/dev/null 2>&1 || true
}
trap limpiar EXIT

printf '%s▶ Creando worktree de origin/main en %s…%s\n' "$AZUL" "$TMP_WORKTREE" "$FIN"
# A propósito NO se hace `git fetch` acá: el push/fetch por SSH de este repo pide
# passphrase (es interactivo) y colgaría el harness. Se compara contra el
# origin/main que ya está en el clon local; si lo querés fresco, actualizalo vos
# antes con el fetch read-only por HTTPS:
#   git fetch https://github.com/nievasdev/uruleyes.git main:refs/remotes/origin/main
git -C "$RAIZ" rev-parse --verify origin/main >/dev/null 2>&1 || {
  printf '%s✗ No existe la ref origin/main en el clon local.%s\n' "$ROJO" "$FIN"
  exit 2
}
git worktree add "$TMP_WORKTREE" origin/main >/dev/null

# OJO: el worktree es la RAÍZ del repo, no Scrapper/ — el server del lado B vive
# un nivel más abajo. (`$RAIZ` de este script sí es Scrapper/, porque el script
# está en Scrapper/scripts/.)
SCRAPPER_B="$TMP_WORKTREE/Scrapper"

if [ ! -e "$TMP_WORKTREE/node_modules" ]; then
  # Symlink al node_modules del checkout actual en vez de reinstalar: origin/main
  # está a pocos commits de la rama, las deps son las mismas y así se ahorra un
  # `npm install` completo cada vez que corre el harness.
  #
  # OJO: el repo usa npm workspaces, así que las deps NO están en
  # Scrapper/node_modules (ese directorio está prácticamente vacío) sino
  # hoisteadas en la raíz del repo. El symlink va en la raíz del worktree:
  # Node resuelve subiendo desde Scrapper/ y lo encuentra ahí.
  ln -s "$RAIZ_REPO/node_modules" "$TMP_WORKTREE/node_modules"
fi

# OJO: si el puerto ya estaba ocupado (una corrida interrumpida, o el `npm run
# serve` del usuario), el server nuevo muere con EADDRINUSE dentro del subshell
# en background — algo que `set -euo pipefail` NO atrapa, porque el fallo pasa
# en un proceso hijo, no en el comando que lo lanzó — y `curl /health` le
# responde igual al proceso VIEJO que ya estaba escuchando ahí. Sin chequear
# que el PID lanzado sigue vivo, el harness terminaría comparando código viejo
# o ajeno y podría imprimir "TODO VERDE ✓", la señal que se usa como portón de
# deploy.
esperar_health() {
  local puerto="$1" nombre="$2" pid="$3" intentos=0
  until curl -sf "http://127.0.0.1:${puerto}/health" >/dev/null 2>&1; do
    if ! kill -0 "$pid" 2>/dev/null; then
      printf '%s✗ %s murió antes de responder /health en :%s (¿el puerto ya estaba ocupado?).%s\n' "$ROJO" "$nombre" "$puerto" "$FIN"
      exit 2
    fi
    intentos=$((intentos + 1))
    if [ "$intentos" -gt 60 ]; then
      printf '%s✗ %s no respondió /health en :%s tras 60s.%s\n' "$ROJO" "$nombre" "$puerto" "$FIN"
      exit 2
    fi
    sleep 1
  done
}

# ── levantar los dos servers ────────────────────────────────────────────────
# GOTCHA: db.ts busca el .env en Scrapper/.env (dotenv.config() relativo al
# cwd), así que si no pasamos DATABASE_URL explícito acá, cada server toma
# la base que diga ESE .env (probablemente "uruleyes", no "uruleyes_codigos")
# en vez de la base que queremos comparar. Pasarlo a mano evita la sorpresa.
printf '%s▶ Levantando lado A (rama actual) en :%s…%s\n' "$AZUL" "$PUERTO_A" "$FIN"
(
  cd "$RAIZ"
  DATABASE_URL="$DATABASE_URL_AB" PORT="$PUERTO_A" ADMIN_KEY="$ADMIN_KEY" \
    npx tsx src/server.ts
) &
PID_A=$!

# GOTCHA: los dos servers corren ejecutarMigraciones() contra la MISMA base, y si
# arrancan a la vez se trababan entre sí pidiendo AccessExclusiveLock sobre tablas
# cruzadas (Postgres: "deadlock detected", 40P01) — el lado B moría y el script salía
# con exit 2. Por eso se espera a que A termine de migrar ANTES de levantar B. De paso
# escalona el pico de RAM: cada server sostiene ~2,4 GB de RSS por las arenas de
# onnxruntime del pool de embeddings.
printf '%s▶ Esperando a que el lado A responda /health…%s\n' "$AZUL" "$FIN"
esperar_health "$PUERTO_A" "lado A" "$PID_A"

printf '%s▶ Levantando lado B (origin/main) en :%s…%s\n' "$AZUL" "$PUERTO_B" "$FIN"
(
  cd "$SCRAPPER_B"
  DATABASE_URL="$DATABASE_URL_AB" PORT="$PUERTO_B" ADMIN_KEY="$ADMIN_KEY" \
    npx tsx src/server.ts
) &
PID_B=$!

printf '%s▶ Esperando a que el lado B responda /health…%s\n' "$AZUL" "$FIN"
esperar_health "$PUERTO_B" "lado B" "$PID_B"
printf '%s✓ Los dos servers están arriba.%s\n' "$VERDE" "$FIN"

# ── correr el harness ───────────────────────────────────────────────────────
printf '\n%s▶ Corriendo eval-fragmento.ts…%s\n' "$AZUL" "$FIN"
EXIT_CODE=0
AB_URL_A="http://127.0.0.1:${PUERTO_A}" \
AB_URL_B="http://127.0.0.1:${PUERTO_B}" \
ADMIN_KEY="$ADMIN_KEY" \
  npx tsx scripts/eval-fragmento.ts || EXIT_CODE=$?

# OJO: exit 1 = el harness corrió y detectó regresiones. Cualquier otro código
# = el harness NO llegó a concluir (un 429 del rate limit, un server caído, un
# error de red). Confundirlos es peligroso: "falló" no es "está verde", pero
# tampoco es "empeoró", y el mensaje tiene que decir cuál de las dos cosas pasó.
if [ "$EXIT_CODE" -eq 0 ]; then
  printf '\n%sTODO VERDE ✓ — ninguna consulta empeoró.%s\n' "$VERDE" "$FIN"
elif [ "$EXIT_CODE" -eq 1 ]; then
  printf '\n%sHubo REGRESIONES — revisá la tabla antes de deployar.%s\n' "$ROJO" "$FIN"
elif [ "$EXIT_CODE" -eq 4 ]; then
  printf '\n%sEl RANKING CAMBIÓ entre A y B — el cambio no es display-only.\n' "$ROJO"
  printf '  La comparación de fragmentos no es válida: se están comparando resultados distintos.%s\n' "$FIN"
else
  printf '\n%s⚠ El harness no pudo concluir (exit %s) — el resultado NO es concluyente.%s\n' \
    "$AMAR" "$EXIT_CODE" "$FIN"
fi

exit "$EXIT_CODE"
