/**
 * Test del entry point `src/api/main.ts`: sin lógica propia a propósito
 * (Task 5 del plan de cobertura) — solo llama a `arrancar()` de server.ts.
 * Se cubre mockeando ese módulo entero e importando main.ts, así el test
 * no levanta ningún server real ni toca la base de datos.
 */
import { describe, it, expect, vi } from "vitest";

const arrancar = vi.fn(async () => undefined);

vi.mock("../api/server.js", () => ({ arrancar }));

describe("main.ts (entry point)", () => {
  it("llama a arrancar() una vez al importarse", async () => {
    await import("../api/main.js");
    expect(arrancar).toHaveBeenCalledTimes(1);
  });
});
