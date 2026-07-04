#!/usr/bin/env bash
#
# test-all.sh — corre TODA la verificación de Uruleyes con un solo comando.
#
# Por defecto (sin flags) corre, para AMBOS proyectos (Scrapper y app):
#     1. typecheck   (tsc)
#     2. lint        (eslint)
#     3. tests unitarios (vitest run)
#
# Flags opcionales:
#     --int    además, tests de integración del API (solo si hay TEST_DATABASE_URL)
#     --load   además, pruebas de carga (necesitan el API corriendo; tardan minutos)
#     --quick  solo los tests unitarios (saltea typecheck y lint)
#
# Sale con código != 0 ante la primera etapa que falle (fail-fast) e imprime
# un resumen al final. Pensado para correr local y en CI.
#
set -uo pipefail

RAIZ="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRAPPER="$RAIZ/Scrapper"
APP="$RAIZ/app"

# ── flags ───────────────────────────────────────────────────────────────────
CORRER_INT=0
CORRER_LOAD=0
QUICK=0
for arg in "$@"; do
  case "$arg" in
    --int)   CORRER_INT=1 ;;
    --load)  CORRER_LOAD=1 ;;
    --quick) QUICK=1 ;;
    -h|--help)
      grep '^#' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Flag desconocida: $arg (usá --help)"; exit 2 ;;
  esac
done

# ── helpers ─────────────────────────────────────────────────────────────────
ROJO=$'\e[31m'; VERDE=$'\e[32m'; AMAR=$'\e[33m'; AZUL=$'\e[36m'; FIN=$'\e[0m'
FALLOS=()
PASOS=()

# corré <etiqueta> <dir> <comando...>
corre() {
  local etiqueta="$1"; local dir="$2"; shift 2
  printf '\n%s━━━ %s %s━━━%s\n' "$AZUL" "$etiqueta" "" "$FIN"
  if ( cd "$dir" && "$@" ); then
    PASOS+=("$etiqueta")
    printf '%s✓ %s%s\n' "$VERDE" "$etiqueta" "$FIN"
  else
    FALLOS+=("$etiqueta")
    printf '%s✗ %s%s\n' "$ROJO" "$etiqueta" "$FIN"
    resumen_y_salir 1
  fi
}

resumen_y_salir() {
  printf '\n%s══════════ RESUMEN ══════════%s\n' "$AZUL" "$FIN"
  for p in "${PASOS[@]:-}"; do [ -n "$p" ] && printf '  %s✓%s %s\n' "$VERDE" "$FIN" "$p"; done
  if [ "${#FALLOS[@]}" -gt 0 ]; then
    for f in "${FALLOS[@]}"; do printf '  %s✗%s %s\n' "$ROJO" "$FIN" "$f"; done
    printf '\n%sFALLÓ%s — corregí lo de arriba y volvé a correr.\n' "$ROJO" "$FIN"
    exit "${1:-1}"
  fi
  printf '\n%sTODO VERDE ✓%s\n' "$VERDE" "$FIN"
  exit 0
}

# ── Scrapper (npm) ──────────────────────────────────────────────────────────
if [ "$QUICK" -eq 0 ]; then
  corre "Scrapper · typecheck" "$SCRAPPER" npm run --silent typecheck
  corre "Scrapper · lint"      "$SCRAPPER" npm run --silent lint
fi
corre "Scrapper · unit"        "$SCRAPPER" npm run --silent test

# ── app (pnpm) ──────────────────────────────────────────────────────────────
if [ "$QUICK" -eq 0 ]; then
  corre "app · typecheck" "$APP" pnpm run typecheck
  corre "app · lint"      "$APP" pnpm run lint
fi
corre "app · unit"        "$APP" pnpm run test

# ── integración del API (opcional) ──────────────────────────────────────────
# Con TEST_DATABASE_URL usa esa base; si no, levanta un Postgres efímero
# descartable (necesita `initdb` en el PATH). Si no hay ninguno, se saltea.
if [ "$CORRER_INT" -eq 1 ]; then
  if [ -n "${TEST_DATABASE_URL:-}" ]; then
    corre "Scrapper · integración" "$SCRAPPER" npm run --silent test:int
  elif command -v initdb >/dev/null 2>&1; then
    corre "Scrapper · integración (pg efímero)" "$SCRAPPER" npm run --silent test:int:efimero
  else
    printf '\n%s⚠ --int: no hay TEST_DATABASE_URL ni initdb en el PATH; se saltea la integración.%s\n' "$AMAR" "$FIN"
    printf '   Opción A: export TEST_DATABASE_URL=postgres://user:pass@host:5432/uruleyes_test\n'
    printf '   Opción B: instalá postgresql (trae initdb) y se levanta una base efímera sola.\n'
  fi
fi

# ── carga (opcional; necesita el API vivo) ──────────────────────────────────
if [ "$CORRER_LOAD" -eq 1 ]; then
  printf '\n%s⚠ Las pruebas de carga necesitan el API corriendo (npm run serve) y una DB poblada.%s\n' "$AMAR" "$FIN"
  corre "Scrapper · carga" "$SCRAPPER" npm run --silent test:load
fi

resumen_y_salir 0
