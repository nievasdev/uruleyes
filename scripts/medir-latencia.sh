#!/usr/bin/env bash
# ──────────────────────────────────────────────────────────
# medir-latencia.sh
# Mide la latencia del backend (/api/admin/buscar/leyes — mismo
# ranking que /buscar/leyes pero SIN log y sin client-secret)
# contra localhost en el server, salteando Cloudflare, para
# comparar antes/después del ranking híbrido de /leyes (Track B N4).
#
# Carga = queries CONCEPTUALES amplias (modo "and", mucho volumen):
# ejercitan la ventana FTS de ranking + (tras Track B) la rama
# semántica — el PEOR caso de latencia. Las golden que caen en
# modo "filtros" (alias/nro de ley) son lookups por índice y NO
# sirven para medir el costo del ranking, por eso no se usan acá.
#
# OJO rate limit: el canal admin limita a 60 req/min. El script
# pausa entre requests y reintenta los 429, midiendo SOLO las 200.
#
# Uso (desde el sistema local):
#   K=$(cat <archivo con la ADMIN_KEY>) \
#     tailscale ssh "$URULEYES_SSH" 'bash -s' < scripts/medir-latencia.sh "$K"
#   (URULEYES_SSH = usuario@host del server, ej. deploy@mi-server)
#
# Variables:
#   BASE_URL   default http://127.0.0.1:4000
#   ITER       mediciones (200 OK) por query (default 12)
#   WARMUP     requests de calentamiento por query, descartadas (default 2)
#   PAUSA      segundos entre requests, respeta el rate limit (default 1.2)
#   PAGESIZE   default 20
# ──────────────────────────────────────────────────────────
set -uo pipefail

ADMIN_KEY="${1:-${ADMIN_KEY:-}}"
BASE_URL="${BASE_URL:-http://127.0.0.1:4000}"
ITER="${ITER:-12}"
WARMUP="${WARMUP:-2}"
PAUSA="${PAUSA:-1.2}"
PAGESIZE="${PAGESIZE:-20}"

if [ -z "$ADMIN_KEY" ]; then
  echo "Falta ADMIN_KEY (pasala como \$1 o env ADMIN_KEY)" >&2
  exit 1
fi

EP="${BASE_URL}/api/admin/buscar/leyes"
QUERIES=(
  "despido"
  "accidente de trabajo"
  "arrendamiento"
  "impuesto a la renta"
  "medio ambiente"
  "violencia de género"
  "propiedad horizontal"
  "alquiler inquilino paga"
)

# Una request midiendo time_total; reintenta en 429. Imprime segundos (200) o nada.
medir_una() {
  local q="$1" intentos=0 out code t
  while :; do
    out=$(curl -s -G --data-urlencode "q=${q}" --data-urlencode "pageSize=${PAGESIZE}" \
               -H "X-Admin-Key: ${ADMIN_KEY}" -o /dev/null -w '%{http_code} %{time_total}' "$EP")
    code="${out%% *}"; t="${out##* }"
    if [ "$code" = "200" ]; then echo "$t"; return 0; fi
    intentos=$((intentos+1)); [ "$intentos" -gt 8 ] && { echo "ERR:$code" >&2; return 1; }
    sleep 2
  done
}

percentil() { # $1 = p(0-100); stdin = segundos por línea; imprime ms
  sort -n | awk -v p="$1" '{a[NR]=$1} END{ if(NR==0){print "n/a";exit}
    i=int((p/100.0)*(NR-1))+1; printf "%.1f", a[i]*1000 }'
}
media_ms() { awk '{s+=$1;n++} END{ if(n==0)print "n/a"; else printf "%.1f",(s/n)*1000 }'; }

TODOS=$(mktemp); trap 'rm -f "$TODOS"' EXIT

printf "%-26s %8s %8s %8s %8s %8s\n" "query" "min" "p50" "p95" "max" "media"
printf "%-26s %8s %8s %8s %8s %8s\n" "--------------------------" "------" "------" "------" "------" "------"

for q in "${QUERIES[@]}"; do
  for _ in $(seq 1 "$WARMUP"); do medir_una "$q" >/dev/null || true; sleep "$PAUSA"; done
  tiempos=$(mktemp)
  for _ in $(seq 1 "$ITER"); do
    t=$(medir_una "$q") && { echo "$t" >> "$tiempos"; echo "$t" >> "$TODOS"; }
    sleep "$PAUSA"
  done
  printf "%-26s %7sms %7sms %7sms %7sms %7sms\n" "$q" \
    "$(percentil 0 < "$tiempos")" "$(percentil 50 < "$tiempos")" \
    "$(percentil 95 < "$tiempos")" "$(percentil 100 < "$tiempos")" "$(media_ms < "$tiempos")"
  rm -f "$tiempos"
done

echo ""
echo "── AGREGADO (${ITER} iter/query, warmup ${WARMUP}, pausa ${PAUSA}s) ──"
printf "p50=%sms  p95=%sms  media=%sms  (n=%s OK)\n" \
  "$(percentil 50 < "$TODOS")" "$(percentil 95 < "$TODOS")" "$(media_ms < "$TODOS")" "$(wc -l < "$TODOS" | tr -d ' ')"
