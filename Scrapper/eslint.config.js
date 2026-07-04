// ESLint flat config — Scrapper (Node + TypeScript, sin type-checking para correr rápido).
// Correr: npm run lint   ·   autofix: npm run lint:fix
const js = require("@eslint/js");
const tseslint = require("typescript-eslint");

module.exports = tseslint.config(
  {
    ignores: [
      "dist/**",
      "node_modules/**",
      "legacy/**",
      "loadtest/**",
      "coverage/**",
      "eslint.config.js", // este archivo es CommonJS y se autoexcluye
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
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
