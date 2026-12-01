/**
 * Tests de descargarRango (scraper.ts) — fetch simulado, sin red ni DB.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { descargarRango, MAX_REINTENTOS, USER_AGENT_PARLAMENTO } from "../ingesta/scraper";
import { USER_AGENT } from "../comun/utils";

const DESDE = "2026-11-17";
const HASTA = "2026-12-01";
const LEYES = [{ Numero_de_Ley: "20500" }];

function respuesta(status: number, cuerpo: unknown = LEYES): Response {
  return new Response(JSON.stringify(cuerpo), { status });
}

function userAgentDelPedido(fetchFalso: ReturnType<typeof vi.fn>, n = 0): string {
  const init = fetchFalso.mock.calls[n][1] as RequestInit;
  return (init.headers as Record<string, string>)["User-Agent"];
}

/** Corre descargarRango avanzando el reloj falso para que los backoff no esperen de verdad. */
async function descargarConReloj(): Promise<{ resultado?: unknown; error?: Error }> {
  const promesa = descargarRango(DESDE, HASTA).then(
    resultado => ({ resultado }),
    (error: Error) => ({ error }),
  );
  await vi.runAllTimersAsync();
  return promesa;
}

describe("descargarRango", () => {
  let fetchFalso: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, "log").mockImplementation(() => {});
    fetchFalso = vi.fn();
    vi.stubGlobal("fetch", fetchFalso);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  describe("¿con qué User-Agent le pide a parlamento?", () => {
    it("usa el User-Agent de navegador, porque parlamento rechaza con 403 a los que no lo son", async () => {
      fetchFalso.mockResolvedValue(respuesta(200));

      await descargarConReloj();

      expect(userAgentDelPedido(fetchFalso)).toBe(USER_AGENT_PARLAMENTO);
    });

    it("el User-Agent de navegador es distinto del general, que siguen usando IMPO y la BJN", () => {
      expect(USER_AGENT_PARLAMENTO).not.toBe(USER_AGENT);
      expect(USER_AGENT_PARLAMENTO).toMatch(/^Mozilla\/5\.0 /);
    });
  });

  describe("¿cuándo reintenta?", () => {
    it("no reintenta un 403: insistir ante un rechazo es lo que hace un bot", async () => {
      fetchFalso.mockResolvedValue(respuesta(403));

      const { error } = await descargarConReloj();

      expect(fetchFalso).toHaveBeenCalledTimes(1);
      expect(error?.message).toContain("HTTP 403");
    });

    it("no reintenta otros errores 4xx, como un 404", async () => {
      fetchFalso.mockResolvedValue(respuesta(404));

      await descargarConReloj();

      expect(fetchFalso).toHaveBeenCalledTimes(1);
    });

    it("sí reintenta un 429, que pide esperar y volver a probar", async () => {
      fetchFalso.mockResolvedValue(respuesta(429));

      await descargarConReloj();

      expect(fetchFalso).toHaveBeenCalledTimes(MAX_REINTENTOS);
    });

    it("sí reintenta un 500 hasta agotar los intentos", async () => {
      fetchFalso.mockResolvedValue(respuesta(500));

      const { error } = await descargarConReloj();

      expect(fetchFalso).toHaveBeenCalledTimes(MAX_REINTENTOS);
      expect(error?.message).toContain(`Falló después de ${MAX_REINTENTOS} intentos`);
    });

    it("sí reintenta un error de red y devuelve las leyes si el siguiente intento anda", async () => {
      fetchFalso.mockRejectedValueOnce(new TypeError("fetch failed")).mockResolvedValue(respuesta(200));

      const { resultado } = await descargarConReloj();

      expect(fetchFalso).toHaveBeenCalledTimes(2);
      expect(resultado).toEqual(LEYES);
    });
  });
});
