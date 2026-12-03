import { defineConfig } from "vitest/config";

// Tests del backend. Los unitarios (src/**/__tests__) son puros: no tocan la DB.
// Los de integración (que necesitan Postgres) se separan por convención de nombre
// *.int.test.ts y solo corren si hay TEST_DATABASE_URL (ver test-all.sh).
export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
    // Los *.int.test.ts (integración, necesitan Postgres) van por su propia
    // config (vitest.int.config.ts); el runner unitario por defecto los excluye.
    exclude: ["**/node_modules/**", "**/dist/**", "legacy/**", "loadtest/**", "**/*.int.test.ts"],
    // Off by default; scripts/cobertura.sh turns it on. Declaring the provider here is what
    // tells knip that @vitest/coverage-v8 is used.
    coverage: { provider: "v8" },
  },
});
