import { describe, expect, it } from "vitest";
import {
  BridgeStatusSchema,
  IncrementalEventSchema,
  NoteDeletedSchema,
  NoteRenamedSchema,
  NoteUpsertedSchema,
  PROTOCOL_VERSION,
} from "../src/index.js";

const VALID_MESSAGE_ID = "55555555-5555-4555-8555-555555555555";
const VALID_SNAPSHOT_ID = "66666666-6666-4666-8666-666666666666";
const VALID_TIMESTAMP = "2026-12-09T22:25:00.000Z";
const VALID_HASH = "b".repeat(64);

function createValidNoteUpserted() {
  return {
    type: "note.upserted" as const,
    protocolVersion: PROTOCOL_VERSION,
    messageId: VALID_MESSAGE_ID,
    timestamp: VALID_TIMESTAMP,
    vaultId: "synthetic-vault-01",
    sequence: 2,
    notePath: "contabilidade e sociedade/frequência exemplo 30%.md",
    title: "frequência exemplo 30%",
    courseId: "contabilidade e sociedade",
    contentHash: VALID_HASH,
    modifiedAt: VALID_TIMESTAMP,
    frontmatter: {
      cadeira: "contabilidade e sociedade",
      data_avaliacao: "2026-12-20",
      peso: "30%",
      nota: null,
    },
    tags: ["#dúvida"],
  };
}

describe("Incremental event contracts", () => {
  it("accepts valid NoteUpserted, NoteDeleted, NoteRenamed, and BridgeStatus events", () => {
    const upserted = createValidNoteUpserted();
    expect(NoteUpsertedSchema.safeParse(upserted).success).toBe(true);
    expect(IncrementalEventSchema.safeParse(upserted).success).toBe(true);

    const deleted = {
      type: "note.deleted",
      protocolVersion: PROTOCOL_VERSION,
      messageId: VALID_MESSAGE_ID,
      timestamp: VALID_TIMESTAMP,
      vaultId: "synthetic-vault-01",
      sequence: 3,
      notePath: "contabilidade e sociedade/nota removida.md",
      previousContentHash: VALID_HASH,
    };
    expect(NoteDeletedSchema.safeParse(deleted).success).toBe(true);
    expect(IncrementalEventSchema.safeParse(deleted).success).toBe(true);

    const renamed = {
      type: "note.renamed",
      protocolVersion: PROTOCOL_VERSION,
      messageId: VALID_MESSAGE_ID,
      timestamp: VALID_TIMESTAMP,
      vaultId: "synthetic-vault-01",
      sequence: 4,
      oldPath: "contabilidade e sociedade/antigo.md",
      newPath: "contabilidade e sociedade/novo.md",
      contentHash: VALID_HASH,
    };
    expect(NoteRenamedSchema.safeParse(renamed).success).toBe(true);
    expect(IncrementalEventSchema.safeParse(renamed).success).toBe(true);

    const status = {
      type: "bridge.status",
      protocolVersion: PROTOCOL_VERSION,
      messageId: VALID_MESSAGE_ID,
      timestamp: VALID_TIMESTAMP,
      state: "ready",
      pluginConnected: true,
      activeVaultId: "synthetic-vault-01",
      lastSnapshotId: VALID_SNAPSHOT_ID,
      lastSequence: 4,
      uptimeMs: 12500,
    };
    expect(BridgeStatusSchema.safeParse(status).success).toBe(true);
    expect(IncrementalEventSchema.safeParse(status).success).toBe(true);
  });

  it("rejects events without a valid messageId", () => {
    const { messageId: _missingId, ...withoutId } = createValidNoteUpserted();
    expect(NoteUpsertedSchema.safeParse(withoutId).success).toBe(false);
    expect(IncrementalEventSchema.safeParse(withoutId).success).toBe(false);

    expect(
      NoteUpsertedSchema.safeParse({
        ...createValidNoteUpserted(),
        messageId: "not-a-uuid",
      }).success,
    ).toBe(false);

    expect(
      NoteUpsertedSchema.safeParse({
        ...createValidNoteUpserted(),
        messageId: "",
      }).success,
    ).toBe(false);
  });

  it("rejects events with invalid timestamps", () => {
    const invalidTimestamps = [
      "not-a-timestamp",
      "2026-12-09",
      "2026-12-09T22:25:00", // missing timezone offset
      "2026-02-30T10:00:00.000Z", // invalid calendar date
      "2026-13-01T10:00:00.000Z",
      1733783100000,
    ];

    for (const invalidTimestamp of invalidTimestamps) {
      const payload = {
        ...createValidNoteUpserted(),
        timestamp: invalidTimestamp,
      };
      expect(NoteUpsertedSchema.safeParse(payload).success).toBe(false);
      expect(IncrementalEventSchema.safeParse(payload).success).toBe(false);
    }
  });

  it("rejects NoteRenamed when oldPath equals newPath", () => {
    const identicalRename = {
      type: "note.renamed",
      protocolVersion: PROTOCOL_VERSION,
      messageId: VALID_MESSAGE_ID,
      timestamp: VALID_TIMESTAMP,
      vaultId: "synthetic-vault-01",
      sequence: 5,
      oldPath: "contabilidade e sociedade/mesmo.md",
      newPath: "contabilidade e sociedade/mesmo.md",
    };

    expect(NoteRenamedSchema.safeParse(identicalRename).success).toBe(false);
    expect(IncrementalEventSchema.safeParse(identicalRename).success).toBe(
      false,
    );
  });
});
