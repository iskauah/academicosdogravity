import { describe, expect, it } from "vitest";
import {
  HandshakeRequestSchema,
  HandshakeResponseSchema,
  PROTOCOL_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
  evaluateHandshakeRequest,
  isProtocolVersionCompatible,
} from "../src/index.js";

const VALID_MESSAGE_ID = "11111111-1111-4111-8111-111111111111";
const VALID_OPERATION_ID = "22222222-2222-4222-8222-222222222222";
const VALID_TIMESTAMP = "2026-12-09T22:15:00.000Z";

function createValidHandshakeRequest() {
  return {
    type: "handshake.request" as const,
    protocolVersion: PROTOCOL_VERSION,
    messageId: VALID_MESSAGE_ID,
    operationId: VALID_OPERATION_ID,
    timestamp: VALID_TIMESTAMP,
    clientKind: "obsidian-plugin" as const,
    clientVersion: "0.0.1",
    capabilities: ["vault.snapshot.read", "vault.events.stream"] as const,
  };
}

describe("Handshake contracts", () => {
  it("accepts a valid HandshakeRequest", () => {
    const payload = createValidHandshakeRequest();
    const result = HandshakeRequestSchema.safeParse(payload);

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.protocolVersion).toBe("1.0.0");
      expect(result.data.clientKind).toBe("obsidian-plugin");
      expect(result.data.capabilities).toEqual([
        "vault.snapshot.read",
        "vault.events.stream",
      ]);
    }
  });

  it("rejects HandshakeRequest with incompatible major or minor protocolVersion", () => {
    for (const incompatibleVersion of ["0.9.0", "1.0.1", "1.1.0", "2.0.0"]) {
      const payload = {
        ...createValidHandshakeRequest(),
        protocolVersion: incompatibleVersion,
      };

      const schemaResult = HandshakeRequestSchema.safeParse(payload);
      expect(schemaResult.success).toBe(false);

      const evaluation = evaluateHandshakeRequest(payload);
      expect(evaluation.compatible).toBe(false);
      if (!evaluation.compatible) {
        expect(evaluation.reason).toBe("incompatible_version");
        if (evaluation.reason === "incompatible_version") {
          expect(evaluation.requestedVersion).toBe(incompatibleVersion);
          expect(evaluation.supportedVersions).toEqual(
            SUPPORTED_PROTOCOL_VERSIONS,
          );
        }
      }
    }
  });

  it("rejects non-SemVer protocolVersion strings as invalid_message", () => {
    const payload = {
      ...createValidHandshakeRequest(),
      protocolVersion: "v1",
    };

    expect(HandshakeRequestSchema.safeParse(payload).success).toBe(false);

    const evaluation = evaluateHandshakeRequest(payload);
    expect(evaluation.compatible).toBe(false);
    if (!evaluation.compatible) {
      expect(evaluation.reason).toBe("invalid_message");
    }
  });

  it("accepts valid accepted and rejected HandshakeResponse messages", () => {
    const accepted = {
      type: "handshake.response",
      status: "accepted",
      protocolVersion: PROTOCOL_VERSION,
      messageId: VALID_MESSAGE_ID,
      operationId: VALID_OPERATION_ID,
      timestamp: VALID_TIMESTAMP,
      negotiatedProtocolVersion: PROTOCOL_VERSION,
      serverKind: "local-bridge",
      serverVersion: "0.0.1",
      capabilities: ["vault.snapshot.read", "bridge.status.read"],
    };

    const acceptedResult = HandshakeResponseSchema.safeParse(accepted);
    expect(acceptedResult.success).toBe(true);

    const rejected = {
      type: "handshake.response",
      status: "rejected",
      protocolVersion: PROTOCOL_VERSION,
      messageId: VALID_MESSAGE_ID,
      operationId: VALID_OPERATION_ID,
      timestamp: VALID_TIMESTAMP,
      supportedProtocolVersions: [PROTOCOL_VERSION],
      error: {
        code: "PROTOCOL_VERSION_INCOMPATIBLE",
        message: "Requested protocol version 2.0.0 is not supported",
        requestId: VALID_MESSAGE_ID,
        details: {
          requestedVersion: "2.0.0",
          supportedVersions: [PROTOCOL_VERSION],
        },
      },
    };

    const rejectedResult = HandshakeResponseSchema.safeParse(rejected);
    expect(rejectedResult.success).toBe(true);
  });

  it("rejects unknown excess properties on HandshakeRequest", () => {
    const payload = {
      ...createValidHandshakeRequest(),
      unexpectedField: "should-fail",
    };

    expect(HandshakeRequestSchema.safeParse(payload).success).toBe(false);
  });

  it("checks protocol version compatibility strictly against explicit allowlist", () => {
    expect(isProtocolVersionCompatible("1.0.0")).toBe(true);
    expect(isProtocolVersionCompatible("1.1.0")).toBe(false);
    expect(isProtocolVersionCompatible("2.0.0")).toBe(false);
  });
});
