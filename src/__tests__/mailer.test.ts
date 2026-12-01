/**
 * Tests de enviarMail (mailer.ts) — nodemailer simulado, sin red ni DB.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const sendMail = vi.fn();
vi.mock("nodemailer", () => ({
  default: { createTransport: vi.fn(() => ({ sendMail })) },
}));

import { enviarMail } from "../ingesta/mailer";

const ASUNTO = "Scraper Leyes Promulgadas — resumen";
const TEXTO = "0 leyes nuevas";
const ENV_SMTP = {
  SMTP_HOST: "smtp.example.com",
  SMTP_PORT: "465",
  SMTP_USER: "scraper@example.com",
  SMTP_PASS: "contrasena-de-test",
  MAIL_TO: "destino@example.com",
};

describe("enviarMail", () => {
  let log: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    for (const [clave, valor] of Object.entries(ENV_SMTP)) vi.stubEnv(clave, valor);
    sendMail.mockReset();
    log = vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("manda el mail con el asunto y el texto al destinatario configurado", async () => {
    sendMail.mockResolvedValue({});

    await enviarMail(ASUNTO, TEXTO);

    expect(sendMail).toHaveBeenCalledWith(
      expect.objectContaining({ to: ENV_SMTP.MAIL_TO, subject: ASUNTO, text: TEXTO }),
    );
  });

  it("si el envío falla no tira error: el mail nunca corta la corrida que lo manda", async () => {
    sendMail.mockRejectedValue(new Error("Invalid login: 535-5.7.8 Username and Password not accepted"));

    await expect(enviarMail(ASUNTO, TEXTO)).resolves.toBeUndefined();
  });

  it("si el envío falla deja el aviso con el motivo", async () => {
    sendMail.mockRejectedValue(new Error("Invalid login: 535-5.7.8"));

    await enviarMail(ASUNTO, TEXTO);

    expect(log).toHaveBeenCalledWith(expect.stringContaining("⚠ Mail falló: Error: Invalid login: 535-5.7.8"));
  });

  it("si falta configuración SMTP no intenta mandar nada", async () => {
    vi.stubEnv("SMTP_PASS", "");

    await enviarMail(ASUNTO, TEXTO);

    expect(sendMail).not.toHaveBeenCalled();
  });
});
