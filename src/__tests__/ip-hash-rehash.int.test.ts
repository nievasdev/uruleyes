/**
 * The one-time rehash of the IP hashes stored without a salt (R-97, CA-186): each `ip_hash`
 * becomes `sha256(ip_hash + FEEDBACK_SALT)`, in every table that keeps one, once. Runs on its own
 * database (int-database.setup.mts).
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import crypto from "node:crypto";
import { pool } from "../comun/db";
import { ejecutarMigraciones } from "../comun/migrations";
import { AlreadyRehashedError, rehashIpHashes } from "../api/ip-hash-rehash";

const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;

const SALT = "a-private-salt";
const UNSALTED_A = sha256("190.64.1.1");
const UNSALTED_B = sha256("190.64.2.2");

function sha256(text: string): string {
  return crypto.createHash("sha256").update(text).digest("hex");
}

async function seedHashes(): Promise<void> {
  await pool.query(
    `INSERT INTO busquedas_log (ip_hash, q, q_normalizada, endpoint) VALUES ($1, 'q', 'q', 'leyes'), ($2, 'q', 'q', 'leyes')`,
    [UNSALTED_A, UNSALTED_B],
  );
  await pool.query(
    `INSERT INTO eventos_navegacion (ip_hash, tipo, endpoint, q, q_normalizada, fuente_id)
     VALUES ($1, 'click', 'leyes', 'q', 'q', 'ley-1')`,
    [UNSALTED_A],
  );
  await pool.query(
    `INSERT INTO feedback_votos (ip_hash, q_normalizada, fuente_id) VALUES ($1, 'q', 'ley-1')`,
    [UNSALTED_B],
  );
}

/** Sorted, since rehashing changes the order of the hashes. */
async function hashesOf(table: string): Promise<string[]> {
  const rows = await pool.query<{ ip_hash: string }>(`SELECT ip_hash FROM ${table}`);
  return rows.rows.map(row => row.ip_hash).sort();
}

suite("rehashIpHashes", () => {
  beforeAll(async () => {
    await ejecutarMigraciones();
  });

  beforeEach(async () => {
    await pool.query("TRUNCATE busquedas_log, eventos_navegacion, feedback_votos");
    await pool.query("DROP TABLE IF EXISTS ip_hash_rehashes");
    await seedHashes();
  });

  it("salts every stored hash: sha256(old hash + salt)", async () => {
    await rehashIpHashes({ pool, salt: SALT });

    expect(await hashesOf("busquedas_log")).toEqual([sha256(UNSALTED_A + SALT), sha256(UNSALTED_B + SALT)].sort());
    expect(await hashesOf("eventos_navegacion")).toEqual([sha256(UNSALTED_A + SALT)]);
    expect(await hashesOf("feedback_votos")).toEqual([sha256(UNSALTED_B + SALT)]);
  });

  it("tells how many rows it rehashed in each table", async () => {
    const rehashed = await rehashIpHashes({ pool, salt: SALT });

    expect(rehashed).toEqual({ busquedas_log: 2, eventos_navegacion: 1, feedback_votos: 1 });
  });

  it("refuses a second run, leaving the hashes as the first one did", async () => {
    await rehashIpHashes({ pool, salt: SALT });

    const secondRun = rehashIpHashes({ pool, salt: SALT });

    await expect(secondRun).rejects.toThrow(AlreadyRehashedError);
    await expect(secondRun).rejects.toMatchObject({ name: "AlreadyRehashedError", message: expect.stringContaining("already rehashed") });
    expect(await hashesOf("eventos_navegacion")).toEqual([sha256(UNSALTED_A + SALT)]);
  });

  it("gives its connection back to the pool, after success and after failure", async () => {
    await rehashIpHashes({ pool, salt: SALT });
    await rehashIpHashes({ pool, salt: SALT }).catch(() => undefined);

    expect(pool.totalCount - pool.idleCount).toBe(0);
  });

  it.each([undefined, ""])("refuses to run without a salt (%j), changing nothing", async (salt) => {
    await expect(rehashIpHashes({ pool, salt })).rejects.toMatchObject({ name: "MissingFeedbackSaltError" });
    expect(await hashesOf("feedback_votos")).toEqual([UNSALTED_B]);
  });

  it("changes nothing when a table fails halfway", async () => {
    await pool.query("ALTER TABLE feedback_votos RENAME TO feedback_votos_aside");
    try {
      await expect(rehashIpHashes({ pool, salt: SALT })).rejects.toThrow();
    } finally {
      await pool.query("ALTER TABLE feedback_votos_aside RENAME TO feedback_votos");
    }

    expect(await hashesOf("busquedas_log")).toEqual([UNSALTED_A, UNSALTED_B].sort());
    expect(await rehashIpHashes({ pool, salt: SALT })).toEqual({ busquedas_log: 2, eventos_navegacion: 1, feedback_votos: 1 });
  });
});
