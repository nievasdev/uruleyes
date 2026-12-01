/**
 * Vitest globalSetup for the integration tests: builds, once per run, a template database with the
 * whole schema (the migrations), next to the database in TEST_DATABASE_URL. Each test file then
 * gets its own fresh copy of it (int-database.setup.mts), so no test file can see what another one
 * left behind — the cause of the order-dependent failures.
 *
 * ES module (`.mts`) because the per-file setup needs a top-level `await`.
 */
import pg from "pg";

export const TEMPLATE_URL_VARIABLE = "TEST_TEMPLATE_DATABASE_URL";

export default async function setup(): Promise<(() => Promise<void>) | void> {
  const baseUrl = process.env.TEST_DATABASE_URL;
  if (!baseUrl) return;
  const templateUrl = withDatabase(baseUrl, `${databaseName(baseUrl)}_template`);
  await dropDatabase(baseUrl, databaseName(templateUrl));
  await onServer(baseUrl, `CREATE DATABASE "${databaseName(templateUrl)}"`);
  await runMigrations(templateUrl);
  process.env[TEMPLATE_URL_VARIABLE] = templateUrl;
  return () => dropDatabase(baseUrl, databaseName(templateUrl));
}

async function runMigrations(databaseUrl: string): Promise<void> {
  const original = process.env.TEST_DATABASE_URL;
  process.env.TEST_DATABASE_URL = databaseUrl;
  const { ejecutarMigraciones } = await import("../comun/migrations.js");
  const { pool } = await import("../comun/db.js");
  await ejecutarMigraciones();
  await pool.end();
  process.env.TEST_DATABASE_URL = original;
}

export function databaseName(databaseUrl: string): string {
  return new URL(databaseUrl).pathname.slice(1);
}

export function withDatabase(databaseUrl: string, name: string): string {
  const url = new URL(databaseUrl);
  url.pathname = `/${name}`;
  return url.toString();
}

/** Runs one statement on the server's maintenance database. */
export async function onServer(databaseUrl: string, sql: string): Promise<void> {
  const client = new pg.Client({ connectionString: withDatabase(databaseUrl, "postgres") });
  await client.connect();
  try {
    await client.query(sql);
  } finally {
    await client.end();
  }
}

export async function dropDatabase(databaseUrl: string, name: string): Promise<void> {
  await onServer(databaseUrl, `DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
}
