import { describe, expect, it } from "vitest";
import { ProtocolErrorSchema } from "../src/index.js";

const VALID_REQUEST_ID = "77777777-7777-4777-8777-777777777777";

describe("ProtocolError contract", () => {
  it("accepts a normalized error with optional requestId and safe details", () => {
    const minimal = ProtocolErrorSchema.safeParse({
      code: "VAULT_NOT_CONNECTED",
      message: "Obsidian plugin is currently disconnected from Local Bridge",
    });
    expect(minimal.success).toBe(true);

    const complete = ProtocolErrorSchema.safeParse({
      code: "INVALID_MESSAGE",
      message: "Incoming payload failed schema validation",
      requestId: VALID_REQUEST_ID,
      details: {
        field: "weightPercent",
        reason: "must be <= 100",
        retryable: false,
      },
    });
    expect(complete.success).toBe(true);
  });

  it("rejects unknown error codes and empty messages", () => {
    expect(
      ProtocolErrorSchema.safeParse({
        code: "ARBITRARY_UNREGISTERED_CODE",
        message: "Unknown failure",
      }).success,
    ).toBe(false);

    expect(
      ProtocolErrorSchema.safeParse({
        code: "INTERNAL_ERROR",
        message: "   ",
      }).success,
    ).toBe(false);
  });

  it("rejects stack traces and sensitive keys in error details", () => {
    for (const forbiddenKey of [
      "stack",
      "stackTrace",
      "token",
      "authorization",
      "password",
      "secret",
      "apiKey",
    ]) {
      const result = ProtocolErrorSchema.safeParse({
        code: "INTERNAL_ERROR",
        message: "Sanitized error",
        details: {
          [forbiddenKey]: "leaked-internal-value",
        },
      });
      expect(result.success).toBe(false);
    }
  });

  it("rejects unexpected top-level fields such as stack", () => {
    const result = ProtocolErrorSchema.safeParse({
      code: "INTERNAL_ERROR",
      message: "Failure",
      stack: "Error: boom\n    at internal.ts:1:1",
    });
    expect(result.success).toBe(false);
  });
});
