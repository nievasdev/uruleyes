/**
 * The salt of the IP hashes is required and never empty (R-97, CA-186).
 */
import { describe, it, expect } from "vitest";
import { MissingFeedbackSaltError, requireFeedbackSalt } from "../api/feedback-salt";

const SALT = "a-private-salt";

describe("requireFeedbackSalt", () => {
  it("gives the salt back when there is one", () => {
    expect(requireFeedbackSalt(SALT)).toBe(SALT);
  });

  it.each([
    { case: "missing", salt: undefined },
    { case: "empty", salt: "" },
  ])("refuses a $case salt, saying which variable to set", ({ salt }) => {
    expect(() => requireFeedbackSalt(salt)).toThrow(MissingFeedbackSaltError);
    expect(() => requireFeedbackSalt(salt)).toThrow("FEEDBACK_SALT");
  });

  it("names its error, so the startup log says what failed", () => {
    expect(new MissingFeedbackSaltError().name).toBe("MissingFeedbackSaltError");
  });
});
