import { describe, expect, it } from "vitest";
import {
  AssessmentSchema,
  PROTOCOL_VERSION,
  VaultSnapshotSchema,
} from "../src/index.js";

const VALID_MESSAGE_ID = "33333333-3333-4333-8333-333333333333";
const VALID_SNAPSHOT_ID = "44444444-4444-4444-8444-444444444444";
const VALID_TIMESTAMP = "2026-12-09T22:20:00.000Z";
const VALID_HASH = "a".repeat(64);

function createValidSnapshot() {
  return {
    type: "vault.snapshot" as const,
    protocolVersion: PROTOCOL_VERSION,
    messageId: VALID_MESSAGE_ID,
    timestamp: VALID_TIMESTAMP,
    snapshotId: VALID_SNAPSHOT_ID,
    sequence: 1,
    vault: {
      vaultId: "synthetic-vault-01",
      vaultName: "test-vault",
      obsidianVersion: "1.15.1",
      pluginVersion: "0.0.1",
      noteCount: 2,
    },
    courses: [
      {
        id: "contabilidade e sociedade",
        name: "contabilidade e sociedade",
        folderPath: "contabilidade e sociedade",
      },
    ],
    assessments: [
      {
        notePath: "contabilidade e sociedade/frequência exemplo 30%.md",
        title: "frequência exemplo 30%",
        courseId: "contabilidade e sociedade",
        dueDate: "2026-12-20",
        weightPercent: 30,
        grade: null,
        contentHash: VALID_HASH,
      },
    ],
    studySessions: [
      {
        notePath:
          "contabilidade e sociedade/estudo autónomo/sessão exemplo de 01-12-2026 às 10h00.md",
        title: "sessão exemplo de 01-12-2026 às 10h00",
        courseId: "contabilidade e sociedade",
        sessionType: "prática" as const,
        location: "estudo autónomo" as const,
        date: "2026-12-01",
        time: "10:00",
        topic: "tópico sintético",
        assessmentPath: "contabilidade e sociedade/frequência exemplo 30%.md",
        nextAction: "Rever exercícios sintéticos",
        contentHash: VALID_HASH,
      },
    ],
    nextActions: [
      {
        courseId: "contabilidade e sociedade",
        description: "Rever exercícios sintéticos",
        sourceNotePath:
          "contabilidade e sociedade/estudo autónomo/sessão exemplo de 01-12-2026 às 10h00.md",
        sessionDate: "2026-12-01",
        sessionTime: "10:00",
      },
    ],
  };
}

describe("VaultSnapshot and academic entity contracts", () => {
  it("accepts a valid VaultSnapshot with synthetic data", () => {
    const snapshot = createValidSnapshot();
    const result = VaultSnapshotSchema.safeParse(snapshot);

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.courses).toHaveLength(1);
      expect(result.data.assessments[0]?.weightPercent).toBe(30);
      expect(result.data.nextActions[0]?.description).toBe(
        "Rever exercícios sintéticos",
      );
    }
  });

  it("rejects VaultSnapshot when required fields are missing", () => {
    const base = createValidSnapshot();

    const { vault: _missingVault, ...withoutVault } = base;
    expect(VaultSnapshotSchema.safeParse(withoutVault).success).toBe(false);

    const { snapshotId: _missingSnapshotId, ...withoutSnapshotId } = base;
    expect(VaultSnapshotSchema.safeParse(withoutSnapshotId).success).toBe(
      false,
    );

    const { courses: _missingCourses, ...withoutCourses } = base;
    expect(VaultSnapshotSchema.safeParse(withoutCourses).success).toBe(false);

    const { sequence: _missingSequence, ...withoutSequence } = base;
    expect(VaultSnapshotSchema.safeParse(withoutSequence).success).toBe(false);
  });

  it("rejects Assessment with invalid weightPercent values", () => {
    const validAssessment = createValidSnapshot().assessments[0]!;

    for (const invalidWeight of [0, -10, 100.01, 150, Number.NaN, Infinity, "30%"]) {
      const result = AssessmentSchema.safeParse({
        ...validAssessment,
        weightPercent: invalidWeight,
      });
      expect(result.success).toBe(false);
    }
  });

  it("rejects Assessment with out-of-range grade or invalid calendar date", () => {
    const validAssessment = createValidSnapshot().assessments[0]!;

    expect(
      AssessmentSchema.safeParse({ ...validAssessment, grade: -0.5 }).success,
    ).toBe(false);
    expect(
      AssessmentSchema.safeParse({ ...validAssessment, grade: 20.5 }).success,
    ).toBe(false);
    expect(
      AssessmentSchema.safeParse({ ...validAssessment, dueDate: "2026-02-30" })
        .success,
    ).toBe(false);
    expect(
      AssessmentSchema.safeParse({ ...validAssessment, dueDate: "20-12-2026" })
        .success,
    ).toBe(false);
  });

  it("rejects Windows backslashes and traversal segments in vault paths", () => {
    const validAssessment = createValidSnapshot().assessments[0]!;

    expect(
      AssessmentSchema.safeParse({
        ...validAssessment,
        notePath: "contabilidade e sociedade\\frequência exemplo 30%.md",
      }).success,
    ).toBe(false);

    expect(
      AssessmentSchema.safeParse({
        ...validAssessment,
        notePath: "../segredo.md",
      }).success,
    ).toBe(false);

    expect(
      AssessmentSchema.safeParse({
        ...validAssessment,
        notePath: "/contabilidade e sociedade/nota.md",
      }).success,
    ).toBe(false);
  });
});
