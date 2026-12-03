#!/usr/bin/env bash
#
# test-all.sh — corre TODA la verificación del backend Uruleyes con un solo comando.
#
# Por defecto (sin flags) corre:
#     1. typecheck   (tsc)
#     2. lint        (eslint)
#     3. knip        (archivos, exports y dependencias sin usar)
#     4. tests unitarios (vitest run)
#
# Flags opcionales:
#     --int       además, tests de integración del API (solo si hay TEST_DATABASE_URL)
#     --load      además, pruebas de carga (necesitan el API corriendo; tardan minutos)
#     --quick     solo los tests unitarios (saltea typecheck, lint y knip)
#     --cobertura reemplaza los pasos "unit" e "integración" por un único paso
#                 "cobertura" (npm run test:cobertura, que ya corre los dos suites
#                 con v8 y combina el resultado — implica --int, no hace falta pasarlo
#                 aparte aunque combinarlo no rompe nada)
#
# Sale con código != 0 ante la primera etapa que falle (fail-fast) e imprime
# un resumen al final. Pensado para correr local y en CI.
#
set -uo pipefail

RAIZ="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# ── flags ───────────────────────────────────────────────────────────────────
CORRER_INT=0
CORRER_LOAD=0
QUICK=0
COBERTURA=0
for arg in "$@"; do
  case "$arg" in
    --int)       CORRER_INT=1 ;;
    --load)      CORRER_LOAD=1 ;;
    --quick)     QUICK=1 ;;
    --cobertura) COBERTURA=1; CORRER_INT=1 ;;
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

# ── typecheck + lint + unit ─────────────────────────────────────────────────
if [ "$QUICK" -eq 0 ]; then
  corre "typecheck" "$RAIZ" npm run --silent typecheck
  corre "lint"      "$RAIZ" npm run --silent lint
  corre "knip"      "$RAIZ" npm run --silent knip
fi
if [ "$COBERTURA" -eq 1 ]; then
  # Reemplaza los pasos "unit" e "integración": scripts/cobertura.sh ya corre
  # los dos suites (con TEST_DATABASE_URL o un pg efímero) y combina el resultado.
  corre "cobertura" "$RAIZ" npm run --silent test:cobertura
else
  corre "unit"        "$RAIZ" npm run --silent test:unit

  # ── integración del API (opcional) ────────────────────────────────────────
  # Con TEST_DATABASE_URL usa esa base; si no, levanta un Postgres efímero
  # descartable (necesita `initdb` en el PATH). Si no hay ninguno, se saltea.
  if [ "$CORRER_INT" -eq 1 ]; then
    if [ -n "${TEST_DATABASE_URL:-}" ]; then
      corre "integración" "$RAIZ" npm run --silent test:integracion
    elif command -v initdb >/dev/null 2>&1 || compgen -G "/usr/lib/postgresql/*/bin/initdb" >/dev/null; then
      corre "integración (pg efímero)" "$RAIZ" npm run --silent test:integracion:efimero
    else
      printf '\n%s⚠ --int: no hay TEST_DATABASE_URL ni initdb en el PATH; se saltea la integración.%s\n' "$AMAR" "$FIN"
      printf '   Opción A: export TEST_DATABASE_URL=postgres://user:pass@host:5432/uruleyes_test\n'
      printf '   Opción B: instalá postgresql (trae initdb) y se levanta una base efímera sola.\n'
    fi
  fi
fi

# ── carga (opcional; necesita el API vivo) ──────────────────────────────────
if [ "$CORRER_LOAD" -eq 1 ]; then
  printf '\n%s⚠ Las pruebas de carga necesitan el API corriendo (npm run serve) y una DB poblada.%s\n' "$AMAR" "$FIN"
  corre "carga" "$RAIZ" npm run --silent test:carga
fi

resumen_y_salir 0
