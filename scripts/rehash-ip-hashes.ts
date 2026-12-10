/**
 * One-time rehash of the IP hashes stored without a salt. Run it with the API stopped and
 * FEEDBACK_SALT set to the new private salt; see docs/technical/runbooks/rehash-ip-hashes.md.
 *
 *   FEEDBACK_SALT=… npx tsx scripts/rehash-ip-hashes.ts
 */
import { pool } from "../src/comun/db";
import { rehashIpHashes } from "../src/api/ip-hash-rehash";

rehashIpHashes({ pool, salt: process.env.FEEDBACK_SALT })
  .then(rehashed => process.stdout.write(`Rehashed rows: ${JSON.stringify(rehashed)}\n`))
  .catch(error => {
    process.stderr.write(`${(error as Error).message}\n`);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
