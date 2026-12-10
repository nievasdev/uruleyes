/**
 * The API entry point (`src/api/main.ts`): it starts the server only when the salt of the IP
 * hashes is set (R-97, CA-186). The server module is mocked whole, so nothing real starts.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const arrancar = vi.fn(async () => undefined);

vi.mock("../api/server.js", () => ({ arrancar }));

describe("main.ts (entry point)", () => {
  beforeEach(() => {
    vi.resetModules();
    arrancar.mockClear();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("starts the server once when the salt is set", async () => {
    vi.stubEnv("FEEDBACK_SALT", "a-private-salt");

    await import("../api/main.js");

    expect(arrancar).toHaveBeenCalledTimes(1);
  });

  it("refuses to start without a salt", async () => {
    vi.stubEnv("FEEDBACK_SALT", "");

    // resetModules gives main.ts a fresh copy of the error class, so it is matched by name.
    await expect(import("../api/main.js")).rejects.toMatchObject({ name: "MissingFeedbackSaltError" });
    expect(arrancar).not.toHaveBeenCalled();
  });
});
