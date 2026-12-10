/**
 * One-time rehash of the IP hashes stored while production ran without a salt (R-97, CA-186):
 * each `ip_hash` becomes `sha256(ip_hash + FEEDBACK_SALT)`. The old hashes stop being reversible
 * and stay consistent among themselves, so the history still groups by visitor; new rows, hashed
 * as `sha256(ip + FEEDBACK_SALT)`, do not match them. All tables or none, and never twice: a second
 * run would hash the hashes again.
 */
import type { Pool, PoolClient } from "pg";
import { requireFeedbackSalt } from "./feedback-salt";

const TABLES_WITH_IP_HASH = ["busquedas_log", "eventos_navegacion", "feedback_votos"];

export class AlreadyRehashedError extends Error {
  constructor() {
    super("The IP hashes were already rehashed (table ip_hash_rehashes): a second run would break them");
    this.name = "AlreadyRehashedError";
  }
}

interface Rehash {
  pool: Pool;
  salt: string | undefined;
}

/** The rows rehashed in each table. */
export async function rehashIpHashes({ pool, salt }: Rehash): Promise<Record<string, number>> {
  const privateSalt = requireFeedbackSalt(salt);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const rehashed = await rehashOnce(client, privateSalt);
    await client.query("COMMIT");
    return rehashed;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function rehashOnce(client: PoolClient, salt: string): Promise<Record<string, number>> {
  await client.query("CREATE TABLE IF NOT EXISTS ip_hash_rehashes (done_at TIMESTAMPTZ NOT NULL DEFAULT now())");
  const done = await client.query("SELECT 1 FROM ip_hash_rehashes");
  if (done.rowCount !== 0) throw new AlreadyRehashedError();
  const rehashed: Record<string, number> = {};
  for (const table of TABLES_WITH_IP_HASH) {
    const updated = await client.query(
      `UPDATE ${table} SET ip_hash = encode(sha256(convert_to(ip_hash || $1, 'UTF8')), 'hex')`,
      [salt],
    );
    rehashed[table] = updated.rowCount ?? 0;
  }
  await client.query("INSERT INTO ip_hash_rehashes DEFAULT VALUES");
  return rehashed;
}
