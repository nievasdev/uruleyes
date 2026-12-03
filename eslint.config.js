// ESLint flat config — backend de Uruleyes (Node + TypeScript, sin type-checking para correr rápido).
// Correr: npm run lint   ·   autofix: npm run lint:fix
const js = require("@eslint/js");
const tseslint = require("typescript-eslint");
const sqlNoUnsafeInterpolation = require("./eslint-rules/sql-no-unsafe-interpolation");

// Clean code rules: the part of the quality checklist a linter can enforce.
// The rest (naming, single responsibility, …) is reviewed in each refactor step.
const CLEAN_CODE_RULES = {
  complexity: ["error", 5],
  "max-depth": ["error", 2],
  "max-params": ["error", 2],
  "max-lines-per-function": ["error", { max: 20, skipBlankLines: true, skipComments: true }],
  "no-magic-numbers": "off",
  "@typescript-eslint/no-magic-numbers": [
    "error",
    {
      ignore: [0, 1, -1],
      ignoreArrayIndexes: true,
      ignoreDefaultValues: true,
      ignoreEnums: true,
      ignoreNumericLiteralTypes: true,
      ignoreReadonlyClassProperties: true,
      ignoreTypeIndexes: true,
    },
  ],
  "no-console": ["error", { allow: ["warn", "error"] }],
};

// Files written before these rules existed. The list ONLY SHRINKS: a refactor
// step that touches one of them makes it comply and removes it from here.
// Never add a file.
const LEGACY_FILES = [
  "scripts/cobertura-combinar.mjs",
  "scripts/embeddings-anexos.ts",
  "scripts/eval-fragmento.ts",
  "scripts/eval-ranking.ts",
  "src/__tests__/alias-leyes-db.int.test.ts",
  "src/__tests__/api.admin-bordes.int.test.ts",
  "src/__tests__/api.admin-destacado-sin-embedding.int.test.ts",
  "src/__tests__/api.alias-fragmento.int.test.ts",
  "src/__tests__/api.arranque.int.test.ts",
  "src/__tests__/api.correccion-typos.int.test.ts",
  "src/__tests__/api.cors-rate-defaults.int.test.ts",
  "src/__tests__/api.degradacion-feedback-embed.int.test.ts",
  "src/__tests__/api.degradacion-semantica.int.test.ts",
  "src/__tests__/api.degradacion.int.test.ts",
  "src/__tests__/api.destacados.int.test.ts",
  "src/__tests__/api.feedback-semantico.int.test.ts",
  "src/__tests__/api.feedback-sin-semantica.int.test.ts",
  "src/__tests__/api.int.test.ts",
  "src/__tests__/api.perillas.int.test.ts",
  "src/__tests__/api.perillas.peso-leyes.int.test.ts",
  "src/__tests__/api.promocion-titulo.int.test.ts",
  "src/__tests__/api.semantica.int.test.ts",
  "src/__tests__/api.sentencias-bordes.int.test.ts",
  "src/__tests__/api.sugerencias.int.test.ts",
  "src/__tests__/api.topes-cache.int.test.ts",
  "src/__tests__/bjn-parser.test.ts",
  "src/__tests__/buscar-articulos-core.test.ts",
  "src/__tests__/buscar-leyes-core.test.ts",
  "src/__tests__/busqueda.test.ts",
  "src/__tests__/decretos.test.ts",
  "src/__tests__/embeddings-pool.test.ts",
  "src/__tests__/embeddings-sentencias.int.test.ts",
  "src/__tests__/eval-fragmento.test.ts",
  "src/__tests__/eval.test.ts",
  "src/__tests__/eventos.test.ts",
  "src/__tests__/leyes-matching.test.ts",
  "src/__tests__/middleware.test.ts",
  "src/__tests__/normalizar-anexos.int.test.ts",
  "src/__tests__/normalizar.test.ts",
  "src/__tests__/ranking.test.ts",
  "src/__tests__/scraper.test.ts",
  "src/__tests__/sentencias-api.int.test.ts",
  "src/__tests__/sentencias-core.test.ts",
  "src/__tests__/sugerencias-core.test.ts",
  "src/__tests__/sugerencias-llm.test.ts",
  "src/api/admin.ts",
  "src/api/buscar/articulos-core.ts",
  "src/api/buscar/articulos.ts",
  "src/api/buscar/interpretar.ts",
  "src/api/buscar/leyes-core.ts",
  "src/api/buscar/leyes.ts",
  "src/api/buscar/matching-articulos.ts",
  "src/api/buscar/matching-leyes.ts",
  "src/api/buscar/ranking.ts",
  "src/api/buscar/sentencias.ts",
  "src/api/eventos.ts",
  "src/api/feedback.ts",
  "src/api/middleware.ts",
  "src/api/sentencias.ts",
  "src/api/server-comun.ts",
  "src/api/server.ts",
  "src/comun/destacados-db.ts",
  "src/comun/embeddings/pool.ts",
  "src/comun/embeddings/sentencias.ts",
  "src/comun/utils.ts",
  "src/eval/evaluar.ts",
  "src/eval/fragmento.ts",
  "src/ingesta/backfill.ts",
  "src/ingesta/constitucion.ts",
  "src/ingesta/decretos.ts",
  "src/ingesta/diario.ts",
  "src/ingesta/index.ts",
  "src/ingesta/leyes-historicas.ts",
  "src/ingesta/mailer.ts",
  "src/ingesta/normalizar-core.ts",
  "src/ingesta/normalizar.ts",
  "src/ingesta/resumenes.ts",
  "src/ingesta/scraper.ts",
  "src/ingesta/sentencias/bjn-core.ts",
  "src/ingesta/sentencias/bjn-parser.ts",
  "src/ingesta/sentencias/bjn.ts",
  "src/ingesta/sentencias/core.ts",
  "src/ingesta/sentencias/normalizar.ts",
  "src/ingesta/sentencias/reporte.ts",
  "src/ingesta/sugerencias-core.ts",
  "src/ingesta/sugerencias-llm.ts",
  "src/ingesta/sugerencias.ts",
  "src/ingesta/textos-originales.ts",
  "src/ingesta/textos.ts",
];

const CLEAN_CODE_RULES_OFF = Object.fromEntries(Object.keys(CLEAN_CODE_RULES).map((rule) => [rule, "off"]));

module.exports = tseslint.config(
  {
    ignores: [
      "dist/**",
      "node_modules/**",
      // Worktrees de git que viven DENTRO del repo (.claude/worktrees/<rama>):
      // son checkouts completos de otras ramas, con su propio eslint.config.js
      // y su propio Scrapper/. Los ignores de acá abajo están anclados a la
      // raíz ("legacy/**" no matchea ".claude/worktrees/x/Scrapper/legacy/**"),
      // así que sin esta línea el lint de la rama de trabajo se rompe con
      // errores de código que no es suyo. Cada worktree se lintea solo.
      ".claude/**",
      "legacy/**",
      "loadtest/**",
      "coverage/**",
      ".stryker-tmp/**", // Stryker's sandbox copy of the repo, while a mutation run is going
      "reports/**",
      "eslint.config.js", // este archivo es CommonJS y se autoexcluye
      "eslint-rules/**", // reglas propias, CommonJS igual que este config
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    plugins: {
      local: { rules: { "sql-no-unsafe-interpolation": sqlNoUnsafeInterpolation } },
    },
    languageOptions: {
      globals: {
        // Node + APIs web usadas por el scraper (fetch, AbortController…).
        process: "readonly",
        console: "readonly",
        fetch: "readonly",
        Response: "readonly",
        AbortController: "readonly",
        TextDecoder: "readonly",
        setTimeout: "readonly",
        clearTimeout: "readonly",
        __dirname: "readonly",
        Buffer: "readonly",
      },
    },
    rules: {
      // Permitir argumentos no usados con prefijo _ (patrón habitual en los handlers).
      "@typescript-eslint/no-unused-vars": ["warn", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
      // El scraper usa `any` en pocos puntos de parseo de payloads externos.
      "@typescript-eslint/no-explicit-any": "warn",
      "no-empty": ["error", { allowEmptyCatch: true }],
      // normalizar.ts usa a propósito un espacio no-rompible ( ) en un regex
      // para limpiar el texto de IMPO; no es un error de tipeo.
      "no-irregular-whitespace": ["error", { skipStrings: true, skipRegExps: true, skipTemplates: true }],
      // Ver eslint-rules/sql-no-unsafe-interpolation.js: prohíbe pegar valores
      // de `req` en el TEXTO de una query SQL en vez de pasarlos como
      // parámetro ($1, $2...). No prohíbe interpolar fragmentos de SQL ya
      // armados de forma segura (where/whereSql/expr), ni $${idx}, ni
      // constantes ALL_CAPS.
      "local/sql-no-unsafe-interpolation": "error",
      ...CLEAN_CODE_RULES,
    },
  },
  {
    // The ingest CLI prints its progress: console.log is its output, not debug noise.
    files: ["src/ingesta/**"],
    rules: { "no-console": "off" },
  },
  {
    // Los tests pueden ser más laxos.
    files: ["src/**/__tests__/**", "src/**/*.test.ts"],
    rules: {
      "@typescript-eslint/no-explicit-any": "off",
      // Every describe/it callback is a function, so whole suites would trip it.
      "max-lines-per-function": "off",
    },
  },
  { files: LEGACY_FILES, rules: CLEAN_CODE_RULES_OFF },
);
