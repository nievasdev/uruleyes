#!/usr/bin/env bash
# Cobertura COMBINADA unit + integración (v8). Los dos suites cubren cosas
# distintas (unit: núcleos puros; integración: cáscaras contra Postgres), así
# que cualquiera de los dos por separado subestima: medido 2026-09-21, unit
# 35,6% e integración 49,1% dan 63,8% combinados.
set -euo pipefail
cd "$(dirname "$0")/.."
rm -rf coverage
C=(--coverage.enabled --coverage.provider=v8 "--coverage.include=src/**"
   "--coverage.exclude=src/__tests__/**" --coverage.all --coverage.reporter=json)
npx vitest run "${C[@]}" --coverage.reportsDirectory=coverage/unit
if [ -n "${TEST_DATABASE_URL:-}" ]; then
  npx vitest run --config vitest.int.config.ts "${C[@]}" --coverage.reportsDirectory=coverage/int
else
  bash scripts/con-pg-efimero.sh npx vitest run --config vitest.int.config.ts "${C[@]}" --coverage.reportsDirectory=coverage/int
fi
node scripts/cobertura-combinar.mjs
