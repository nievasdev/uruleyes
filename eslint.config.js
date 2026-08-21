// ESLint flat config — backend de Uruleyes (Node + TypeScript, sin type-checking para correr rápido).
// Correr: npm run lint   ·   autofix: npm run lint:fix
const js = require("@eslint/js");
const tseslint = require("typescript-eslint");
const sqlNoUnsafeInterpolation = require("./eslint-rules/sql-no-unsafe-interpolation");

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
    },
  },
  {
    // Los tests pueden ser más laxos.
    files: ["src/**/__tests__/**", "src/**/*.test.ts"],
    rules: {
      "@typescript-eslint/no-explicit-any": "off",
    },
  },
);
