import { describe, expect, expectTypeOf, it } from "vitest";
import * as contracts from "../src/index.js";
import type {
  Assessment,
  BaseMessage,
  BridgeStatus,
  Course,
  HandshakeRequest,
  HandshakeResponse,
  MessageId,
  NextAction,
  NoteDeleted,
  NoteRenamed,
  NoteUpserted,
  OperationId,
  ProtocolError,
  ProtocolMessage,
  ProtocolVersion,
  StudySession,
  Timestamp,
  VaultMetadata,
  VaultSnapshot,
} from "../src/index.js";

describe("Public API, unknown payload rejection, and type inference", () => {
  it("rejects malformed unknown payloads safely", () => {
    const malformedInputs: unknown[] = [
      null,
      undefined,
      "raw-string",
      42,
      true,
      [],
      {},
      { type: "unknown.event" },
      {
        type: "bridge.status",
        protocolVersion: "1.0.0",
        messageId: "88888888-8888-4888-8888-888888888888",
        timestamp: "2026-12-09T22:30:00.000Z",
        state: "ready",
        pluginConnected: true,
        activeVaultId: null,
        lastSnapshotId: null,
        lastSequence: null,
        uptimeMs: 100,
        extraIllegalField: true,
      },
    ];

    for (const input of malformedInputs) {
      const parsed = contracts.safeParseProtocolMessage(input);
      expect(parsed.success).toBe(false);
      expect(() => contracts.parseProtocolMessage(input)).toThrow();
    }
  });

  it("parses valid protocol messages through the top-level parser", () => {
    const rawMessage: unknown = {
      type: "bridge.status",
      protocolVersion: contracts.PROTOCOL_VERSION,
      messageId: "99999999-9999-4999-8999-999999999999",
      timestamp: "2026-12-09T22:30:00.000Z",
      state: "ready",
      pluginConnected: false,
      activeVaultId: null,
      lastSnapshotId: null,
      lastSequence: null,
      uptimeMs: 0,
    };

    const message = contracts.parseProtocolMessage(rawMessage);
    expect(message.type).toBe("bridge.status");
    if (message.type === "bridge.status") {
      expect(message.state).toBe("ready");
      expect(message.pluginConnected).toBe(false);
    }
  });

  it("exports all required schemas and infers exact public TypeScript types", () => {
    expect(contracts.PROTOCOL_VERSION).toBe("1.0.0");
    expect(contracts.BaseMessageSchema).toBeDefined();
    expect(contracts.HandshakeRequestSchema).toBeDefined();
    expect(contracts.HandshakeResponseSchema).toBeDefined();
    expect(contracts.VaultSnapshotSchema).toBeDefined();
    expect(contracts.NoteUpsertedSchema).toBeDefined();
    expect(contracts.NoteDeletedSchema).toBeDefined();
    expect(contracts.NoteRenamedSchema).toBeDefined();
    expect(contracts.BridgeStatusSchema).toBeDefined();
    expect(contracts.ProtocolErrorSchema).toBeDefined();

    expectTypeOf<ProtocolVersion>().toEqualTypeOf<string>();
    expectTypeOf<MessageId>().toEqualTypeOf<string>();
    expectTypeOf<OperationId>().toEqualTypeOf<string>();
    expectTypeOf<Timestamp>().toEqualTypeOf<string>();
    expectTypeOf<BaseMessage["protocolVersion"]>().toEqualTypeOf<"1.0.0">();
    expectTypeOf<HandshakeRequest["type"]>().toEqualTypeOf<"handshake.request">();
    expectTypeOf<HandshakeResponse["type"]>().toEqualTypeOf<"handshake.response">();
    expectTypeOf<VaultSnapshot["type"]>().toEqualTypeOf<"vault.snapshot">();
    expectTypeOf<VaultMetadata["noteCount"]>().toEqualTypeOf<number>();
    expectTypeOf<Course["folderPath"]>().toEqualTypeOf<string>();
    expectTypeOf<Assessment["weightPercent"]>().toEqualTypeOf<number>();
    expectTypeOf<StudySession["location"]>().toEqualTypeOf<
      "em aula" | "estudo autónomo"
    >();
    expectTypeOf<NextAction["description"]>().toEqualTypeOf<string>();
    expectTypeOf<NoteUpserted["type"]>().toEqualTypeOf<"note.upserted">();
    expectTypeOf<NoteDeleted["type"]>().toEqualTypeOf<"note.deleted">();
    expectTypeOf<NoteRenamed["type"]>().toEqualTypeOf<"note.renamed">();
    expectTypeOf<BridgeStatus["type"]>().toEqualTypeOf<"bridge.status">();
    expectTypeOf<ProtocolError["code"]>().toEqualTypeOf<
      | "PROTOCOL_VERSION_INCOMPATIBLE"
      | "INVALID_MESSAGE"
      | "UNAUTHORIZED"
      | "FORBIDDEN_ORIGIN"
      | "VAULT_NOT_CONNECTED"
      | "RESOURCE_NOT_FOUND"
      | "CONFLICT_VERSION_MISMATCH"
      | "INTERNAL_ERROR"
    >();
    expectTypeOf<ProtocolMessage>().toMatchTypeOf<BaseMessage>();
  });
});
