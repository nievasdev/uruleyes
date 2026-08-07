/**
 * db.ts
 * ──────────────────────────────────────────────────────────
 * Pool de conexiones a PostgreSQL. Lee DATABASE_URL desde .env.
 * ──────────────────────────────────────────────────────────
 */

import { Pool } from "pg";
import * as dotenv from "dotenv";

dotenv.config();

/**
 * En modo test (NODE_ENV=test, que setea vitest) usamos TEST_DATABASE_URL si
 * está, para no tocar nunca la base real desde los tests de integración.
 */
const enTest = process.env.NODE_ENV === "test";
const connectionString = enTest
  ? process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL
  : process.env.DATABASE_URL;

if (!connectionString) {
  throw new Error(
    enTest
      ? "Falta TEST_DATABASE_URL (o DATABASE_URL) para los tests de integración."
      : "Falta la variable de entorno DATABASE_URL. Copiá .env.example a .env y completá las credenciales."
  );
}

/**
 * `max` por defecto de pg es 10; bajo ráfaga del API era un cuello para
 * la rama de DB (ver docs/prueba-carga.md). Configurable por env para
 * ajustar a producción sin tocar código. `statement_timeout` corta
 * queries colgadas para que no acaparen una conexión del pool.
 */
export const pool = new Pool({
  connectionString,
  max: parseInt(process.env.DB_POOL_MAX ?? "25", 10),
  idleTimeoutMillis: parseInt(process.env.DB_IDLE_TIMEOUT_MS ?? "30000", 10),
  statement_timeout: parseInt(process.env.DB_STATEMENT_TIMEOUT_MS ?? "15000", 10),
});

/**
 * Sin este listener, un error en un cliente idle del pool (Postgres reinicia,
 * se corta la red) se propaga como excepción no atrapada y tira el proceso.
 */
pool.on("error", (err) => {
  console.error("Error en cliente idle del pool de Postgres:", err);
});
