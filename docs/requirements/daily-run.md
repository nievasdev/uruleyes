# The daily run

What keeps the corpus up to date without anyone running commands: the daily chain started by
cron, and the mail that reports it. Implementation: `src/ingesta/index.ts` (`--diario`),
`src/ingesta/diario.ts`, `src/ingesta/mailer.ts`. How the cron itself is set up on a server is in
the technical documentation.

Tests named below live in `src/__tests__/mailer.test.ts` unless another file is given.

## Requirements

- **R-147 — The chain.** `--diario` fetches the last 14 days of Parliament's listing and then, in
  order: the current year's decrees (only in the full run, see R-148), the missing IMPO texts,
  the incremental normalization and the missing article embeddings. New laws are therefore
  searchable the same day they are listed.
- **R-148 — Full run and quiet checks.** The full run mails a summary every time, with or without
  new laws (listing each new law's number, date and title). `--solo-novedades`, meant for
  frequent intraday checks, skips the mail when there are no new laws and never scans decrees
  (decrees do not need near-real-time detection).
- **R-149 — The mail never stops the chain.** Mail is a notice, not part of the work: if the
  SMTP configuration is incomplete the mail is skipped with a warning, and if sending fails the
  run warns (`⚠ Mail falló: …`) and goes on. This holds for every job that mails (the daily run,
  the summaries report and the case-law report).
- **R-150 — Dry runs touch nothing.** `--diario --dry-run` fetches and reports but writes nothing,
  sends no mail and runs no chain.
- **R-151 — Self-healing.** Every step only processes what is pending and retries what failed
  last time, so a day that fails (a site down, a quota spent) is caught up by the next run
  without manual work.
- **R-152 — Every command fails loudly.** An unexpected error ends the command with
  `❌ Error fatal` and a non-zero exit code, so cron logs show it.

## Acceptance criteria

- **CA-253** (R-149) — Given a working SMTP, then the mail is sent with its subject and text to
  the configured recipient.
  *Covered by:* `enviarMail › manda el mail con el asunto y el texto al destinatario configurado`.
- **CA-254** (R-149) — Given sending fails (e.g. Gmail rejects the password), then `enviarMail`
  does not throw and warns with the reason.
  *Covered by:* `enviarMail › si el envío falla no tira error…`, `› si el envío falla deja el aviso con el motivo`.
- **CA-255** (R-149) — Given incomplete SMTP configuration, then nothing is sent.
  *Covered by:* `enviarMail › si falta configuración SMTP no intenta mandar nada`.
- **CA-256** (R-147, R-149) — Given the mail fails during `--diario`, then decrees, texts,
  normalization and embeddings still run.
  *No test yet* (verified by hand on the server on 2026-12-01).
- **CA-257** (R-148) — Given `--solo-novedades` and no new laws, then no mail; given
  `--solo-novedades` at all, then no decree scan.
  *No test yet.*
- **CA-258** (R-150) — Given `--dry-run`, then nothing is written, mailed or chained.
  *No test yet.*
- **CA-259** (R-121, R-148) — Given new laws in the window, then the mail lists their number,
  date and title.
  *No test yet.*
- **CA-260** (R-152) — Given an unexpected error, then `❌ Error fatal` and a non-zero exit code.
  *No test yet.*
