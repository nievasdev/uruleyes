import { defineConfig } from "vitest/config";

// Config de los tests de INTEGRACIÓN (necesitan Postgres real). Se separan de
// los unitarios por el sufijo *.int.test.ts; el runner por defecto los excluye
// (ver vitest.config.ts) y este los corre. Necesitan TEST_DATABASE_URL — si no
// está, el test se auto-saltea (describe.skip). Tienen más tiempo de arranque
// por las migraciones + el seed.
export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.int.test.ts"],
    exclude: ["**/node_modules/**", "**/dist/**"],
    testTimeout: 30_000,
    hookTimeout: 60_000,
    fileParallelism: false,
  },
});
