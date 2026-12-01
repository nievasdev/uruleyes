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
    // Every test file runs on its own copy of a template database (schema already migrated), so
    // what one file leaves behind can never change another file's results.
    globalSetup: ["src/__tests__/int-databases.mts"],
    setupFiles: ["src/__tests__/int-database.setup.mts"],
    // Todos los tests de este archivo pegan desde la misma IP (loopback) al
    // mismo rate limit por IP de /api/buscar (MAX_BUSQUEDAS_POR_MINUTO,
    // default 30/min en server.ts) — con la suite completa de búsquedas más
    // los tests de la cascada "sin comillas", se supera ese tope y algún
    // test tarde en el archivo recibe 429 en vez de 200. Se sube acá (no
    // afecta producción, solo el proceso de test) para que la suite entera
    // corra dentro del mismo minuto sin pisar el límite real.
    env: { MAX_BUSQUEDAS_POR_MINUTO: "300" },
  },
});
