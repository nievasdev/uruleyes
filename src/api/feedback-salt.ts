/**
 * The salt of the IP hashes (`ip_hash = sha256(ip + FEEDBACK_SALT)`, R-97). It is required: an
 * empty or public salt lets anyone with the hashes recover the IPs by trying every address.
 */

export class MissingFeedbackSaltError extends Error {
  constructor() {
    super("FEEDBACK_SALT is missing or empty: set it to a private random value (openssl rand -hex 24)");
    this.name = "MissingFeedbackSaltError";
  }
}

export function requireFeedbackSalt(salt: string | undefined): string {
  if (!salt) throw new MissingFeedbackSaltError();
  return salt;
}
