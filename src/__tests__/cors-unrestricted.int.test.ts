/**
 * CORS without an allow-list (server.ts): an empty `CORS_ORIGIN` reflects any origin (R-95;
 * CA-173). Runs on its own database (int-database.setup.mts).
 *
 * CORS_ORIGIN is read once, when server.ts is imported, so it is set in `vi.hoisted` and the app
 * is imported afterwards. It is set to "" rather than deleted: dotenv never overrides a variable
 * that already exists, so a CORS_ORIGIN in the developer's .env cannot leak into this test.
 */
import { describe, it, expect, beforeAll, vi } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { ejecutarMigraciones } from "../comun/migrations";

const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;

vi.hoisted(() => {
  process.env.CORS_ORIGIN = "";
});

const HTTP_OK = 200;
const ANY_ORIGIN = "https://any-site.example";

suite("CORS without an allow-list", () => {
  let app: Express;

  beforeAll(async () => {
    await ejecutarMigraciones();
    const { crearApp } = await import("../api/server.js");
    app = crearApp();
  });

  it("reflects whatever origin the request comes from", async () => {
    const response = await request(app).get("/health").set("Origin", ANY_ORIGIN);

    expect(response.status).toBe(HTTP_OK);
    expect(response.headers["access-control-allow-origin"]).toBe(ANY_ORIGIN);
  });
});
