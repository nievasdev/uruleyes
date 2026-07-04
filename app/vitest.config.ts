import { defineConfig } from "vitest/config";
import preact from "@preact/preset-vite";

// Tests del frontend. Los unitarios actuales son sobre funciones puras
// (motor de diff y adaptadores de la API) y no necesitan DOM, pero dejamos
// el preset de Preact listo para tests de componentes con jsdom más adelante.
export default defineConfig({
  // Cast: el plugin trae los tipos de Vite 8 (los de la app) y vitest empaqueta
  // los de Vite 7; en runtime es compatible, solo choca el tipado cruzado.
  plugins: [preact()] as never,
  test: {
    environment: "node",
    include: ["src/**/*.test.{ts,tsx}"],
    exclude: ["**/node_modules/**", "**/dist/**"],
  },
});
