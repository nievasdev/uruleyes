/**
 * Tests del limitador de cooldown (rate-limit.ts), usado por POST
 * /api/feedback. Puro: reloj inyectado, sin timers reales.
 */
import { describe, it, expect } from "vitest";
import { crearLimitadorCooldown, type Reloj } from "../comun/rate-limit";

/** Reloj controlable a mano para tests deterministas. */
function relojFalso(inicial = 0): Reloj & { avanzar(ms: number): void } {
  let t = inicial;
  return {
    ahora: () => t,
    avanzar(ms: number) { t += ms; },
  };
}

describe("crearLimitadorCooldown", () => {
  it("permite el primer intento de una clave", () => {
    const limitador = crearLimitadorCooldown(90_000, relojFalso());
    expect(limitador.intentar("ip-a")).toEqual({ permitido: true });
  });

  it("bloquea un segundo intento antes de que pase la ventana", () => {
    const reloj = relojFalso();
    const limitador = crearLimitadorCooldown(90_000, reloj);
    expect(limitador.intentar("ip-a")).toEqual({ permitido: true });

    reloj.avanzar(1_000);
    const r = limitador.intentar("ip-a");
    expect(r.permitido).toBe(false);
    if (!r.permitido) expect(r.esperaMs).toBe(89_000);
  });

  it("permite de nuevo pasada la ventana", () => {
    const reloj = relojFalso();
    const limitador = crearLimitadorCooldown(90_000, reloj);
    expect(limitador.intentar("ip-a")).toEqual({ permitido: true });

    reloj.avanzar(90_000);
    expect(limitador.intentar("ip-a")).toEqual({ permitido: true });
  });

  it("cada clave tiene su propio cooldown, independiente de las demás", () => {
    const reloj = relojFalso();
    const limitador = crearLimitadorCooldown(90_000, reloj);
    expect(limitador.intentar("ip-a")).toEqual({ permitido: true });
    expect(limitador.intentar("ip-b")).toEqual({ permitido: true });

    reloj.avanzar(1_000);
    expect(limitador.intentar("ip-a").permitido).toBe(false);
    expect(limitador.intentar("ip-b").permitido).toBe(false);
  });

  it("limpia entradas vencidas sin afectar el comportamiento (muchas claves distintas)", () => {
    const reloj = relojFalso();
    const limitador = crearLimitadorCooldown(1_000, reloj);
    for (let i = 0; i < 5001; i++) {
      limitador.intentar(`clave-${i}`);
      reloj.avanzar(1);
    }
    // Todas las claves vistas hace más de 1000ms ya vencieron; una nueva
    // clave sigue funcionando con normalidad tras la barrida de limpieza.
    expect(limitador.intentar("clave-nueva")).toEqual({ permitido: true });
  });
});
