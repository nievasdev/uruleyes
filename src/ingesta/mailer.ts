/**
 * mailer.ts
 * ──────────────────────────────────────────────────────────
 * Envío del resumen diario por mail (modo --diario), vía SMTP
 * con nodemailer. Configuración por variables de entorno
 * (ver .env.example): SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS,
 * MAIL_FROM, MAIL_TO.
 * ──────────────────────────────────────────────────────────
 */

import nodemailer from "nodemailer";

export async function enviarMail(asunto: string, texto: string): Promise<void> {
  const host = process.env.SMTP_HOST;
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  const from = process.env.MAIL_FROM ?? user;
  const to = process.env.MAIL_TO;

  if (!host || !user || !pass || !to) {
    console.log("  ⚠ Envío de mail omitido: faltan variables SMTP_HOST/SMTP_USER/SMTP_PASS/MAIL_TO en .env");
    return;
  }

  const port = parseInt(process.env.SMTP_PORT ?? "465", 10);

  const transporte = nodemailer.createTransport({
    host,
    port,
    secure: port === 465,
    auth: { user, pass },
  });

  // El mail es un aviso, nunca parte del trabajo: si falla (ej. la contraseña de
  // aplicación de Gmail fue revocada) se avisa y la corrida sigue. Antes esto tiraba,
  // y como diario() manda el mail ANTES de que index.ts encadene textos/normalizar,
  // un SMTP roto frenó toda la ingesta desde 2026-10-02 hasta 2026-12-01.
  try {
    await transporte.sendMail({ from, to, subject: asunto, text: texto });
    console.log(`  ✉ Mail enviado a ${to}`);
  } catch (err) {
    console.log(`  ⚠ Mail falló: ${err}`);
  }
}
