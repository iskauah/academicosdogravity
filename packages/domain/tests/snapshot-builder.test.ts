import { VaultSnapshotSchema } from "@academic-os/contracts";
import { describe, expect, it } from "vitest";
import { DOCUMENTED_COURSES, buildVaultSnapshot } from "../src/index.js";
import {
  FIXTURE_TEST_VAULT_DIR,
  createDeterministicContext,
  loadSyntheticFixtureDirectory,
} from "./fixture-loader.js";

describe("Snapshot Builder on representative 6-course synthetic vault", () => {
  it("identifies all six documented courses, assessments, study sessions, and next actions in a contract-valid VaultSnapshot", () => {
    const files = loadSyntheticFixtureDirectory(FIXTURE_TEST_VAULT_DIR);
    const result = buildVaultSnapshot(files, createDeterministicContext());

    const validation = VaultSnapshotSchema.safeParse(result.snapshot);
    expect(validation.success).toBe(true);

    // All 6 documented curricular units recognized with exact canonical names
    expect(result.snapshot.courses.map((c) => c.id)).toEqual([
      ...DOCUMENTED_COURSES,
    ]);
    expect(result.snapshot.courses).toHaveLength(6);

    // Assessments extracted accurately across all 6 courses (2+2+1+1+2+2 = 10)
    expect(result.snapshot.assessments).toHaveLength(10);

    const gradedAssessments = result.assessments.filter(
      (item) => item.status === "graded",
    );
    expect(gradedAssessments.map((item) => item.assessment.courseId)).toEqual([
      "contabilidade financeira i",
      "matemática aplicada",
    ]);

    const scheduledAssessments = result.assessments.filter(
      (item) => item.status === "scheduled",
    );
    expect(scheduledAssessments).toHaveLength(8);

    // Weight summaries: 5 courses at 100%, gestão at 50% (warning, not error)
    const gestaoWeight = result.courseWeightSummaries.find(
      (s) => s.courseId === "gestão",
    );
    expect(gestaoWeight).toEqual({
      courseId: "gestão",
      assessmentCount: 1,
      totalWeightPercent: 50,
      status: "incomplete",
    });
    expect(
      result.courseWeightSummaries.filter((s) => s.status === "complete"),
    ).toHaveLength(5);

    // Study sessions (7 sessions across all 6 courses, covering all 4 types & both locations)
    expect(result.snapshot.studySessions).toHaveLength(7);
    const types = new Set(
      result.snapshot.studySessions.map((s) => s.sessionType),
    );
    expect(types).toEqual(
      new Set(["aprendizagem", "revisão", "prática", "recuperação ativa"]),
    );
    const locations = new Set(
      result.snapshot.studySessions.map((s) => s.location),
    );
    expect(locations).toEqual(new Set(["em aula", "estudo autónomo"]));

    // Next actions: 6 courses => 6 latest next actions (contabilidade e sociedade selects Dec 8 over Dec 1)
    expect(result.allNextActions).toHaveLength(7);
    expect(result.snapshot.nextActions).toHaveLength(6);
    const csNextAction = result.snapshot.nextActions.find(
      (a) => a.courseId === "contabilidade e sociedade",
    );
    expect(csNextAction?.description).toBe(
      "Consolidar resumo sintético da unidade 3",
    );
    expect(csNextAction?.sessionDate).toBe("2026-12-08");

    // Zero structural_error, invalid_data, or incomplete_data diagnostics on clean representative vault
    const blockingDiagnostics = result.diagnostics.filter(
      (d) =>
        d.category === "structural_error" ||
        d.category === "invalid_data" ||
        d.category === "incomplete_data",
    );
    expect(blockingDiagnostics).toHaveLength(0);

    // Intentional exclusions and weight warning explicitly recorded
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        category: "ignored_note",
        code: "EXCLUDED_TEMPLATE",
      }),
    );
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        category: "ignored_note",
        code: "EXCLUDED_INDEX_NOTE",
      }),
    );
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        category: "ignored_note",
        code: "EXCLUDED_ATTACHMENT",
      }),
    );
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        category: "consistency_warning",
        code: "COURSE_WEIGHT_SUM_UNDER_100",
        courseId: "gestão",
      }),
    );
  });

  it("is strictly deterministic regardless of input file order or NFD/NFC path encoding", () => {
    const files = loadSyntheticFixtureDirectory(FIXTURE_TEST_VAULT_DIR);
    const context = createDeterministicContext();

    const forward = buildVaultSnapshot(files, context);
    const reversed = buildVaultSnapshot([...files].reverse(), context);

    const nfdShuffled = files
      .map((file, idx) => ({
        sortKey: (idx * 7 + 3) % files.length,
        file: {
          ...file,
          path: `./${file.path.normalize("NFD").replaceAll("/", "\\")}`,
        },
      }))
      .sort((a, b) => a.sortKey - b.sortKey)
      .map((entry) => entry.file);

    const shuffledResult = buildVaultSnapshot(nfdShuffled, context);

    expect(reversed).toEqual(forward);
    expect(shuffledResult).toEqual(forward);
    expect(JSON.stringify(reversed)).toBe(JSON.stringify(forward));
    expect(JSON.stringify(shuffledResult)).toBe(JSON.stringify(forward));
  });
});
