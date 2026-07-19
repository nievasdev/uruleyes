/**
 * rate-limit.ts
 * ──────────────────────────────────────────────────────────
 * Limitador de cooldown en memoria, sin dependencias de Express ni DB, para
 * poder testearlo en unidad con un reloj inyectado (sin timers reales). Lo
 * usa POST /api/feedback en server.ts: máximo un voto por ip_hash cada
 * VENTANA_MS (a diferencia de crearRateLimitPorIp en middleware.ts, que es
 * un tope de N requests por ventana fija — acá es un cooldown de UN solo
 * evento por clave, más simple y suficiente para "no votes de nuevo tan
 * rápido").
 * ──────────────────────────────────────────────────────────
 */

export interface Reloj {
  ahora(): number;
}

export const relojReal: Reloj = { ahora: () => Date.now() };

export interface LimitadorCooldown {
  /**
   * Intenta consumir el cupo de `clave`. Si está en cooldown, devuelve
   * `{ permitido: false, esperaMs }` (milisegundos hasta que se libere) sin
   * registrar nada nuevo. Si no, registra el intento y devuelve
   * `{ permitido: true }`.
   */
  intentar(clave: string): { permitido: true } | { permitido: false; esperaMs: number };
}

/**
 * Limpieza perezosa: barre entradas vencidas cada `LIMPIEZA_CADA` claves
 * distintas vistas, para que claves que no vuelven no queden para siempre
 * en memoria (mismo patrón que crearRateLimitPorIp en middleware.ts).
 */
const LIMPIEZA_CADA = 5000;

/** Crea un limitador de cooldown: como mucho un evento por `clave` cada `ventanaMs`. */
export function crearLimitadorCooldown(ventanaMs: number, reloj: Reloj = relojReal): LimitadorCooldown {
  const ultimoIntento = new Map<string, number>();
  let vistas = 0;

  return {
    intentar(clave: string) {
      const ahora = reloj.ahora();
      const anterior = ultimoIntento.get(clave);

      if (anterior !== undefined) {
        const transcurrido = ahora - anterior;
        if (transcurrido < ventanaMs) {
          return { permitido: false, esperaMs: ventanaMs - transcurrido };
        }
      }

      ultimoIntento.set(clave, ahora);
      vistas++;
      if (vistas % LIMPIEZA_CADA === 0) {
        for (const [k, t] of ultimoIntento) {
          if (ahora - t >= ventanaMs) ultimoIntento.delete(k);
        }
      }
      return { permitido: true };
    },
  };
}
