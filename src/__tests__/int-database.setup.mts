/**
 * Runs before each integration test file (vitest.int.config.ts `setupFiles`): clones the template
 * built by int-databases.mts into a database of its own and points TEST_DATABASE_URL at it. The
 * top-level `await` matters: db.ts reads the URL when it is imported, so the copy must exist before
 * the test file is loaded. Dropped when the file ends.
 */
import { afterAll } from "vitest";
import { randomUUID } from "crypto";
import { TEMPLATE_URL_VARIABLE, databaseName, dropDatabase, onServer, withDatabase } from "./int-databases.mjs";

const templateUrl = process.env[TEMPLATE_URL_VARIABLE];

if (templateUrl) {
  const fileDatabase = `${databaseName(templateUrl)}_${randomUUID().replaceAll("-", "")}`;
  await onServer(templateUrl, `CREATE DATABASE "${fileDatabase}" TEMPLATE "${databaseName(templateUrl)}"`);
  process.env.TEST_DATABASE_URL = withDatabase(templateUrl, fileDatabase);
  afterAll(async () => {
    await closeFilePool();
    await dropDatabase(templateUrl, fileDatabase);
  });
}

/** The file's own pool (same module registry as the test file), closed unless the test did it. */
async function closeFilePool(): Promise<void> {
  const { pool } = await import("../comun/db.js");
  if (!pool.ended) await pool.end();
}
