import { describe, expect, it } from "vitest";
import {
  buildVaultSnapshot,
  determineAssessmentStatus,
  type RawVaultFile,
} from "../src/index.js";
import {
  FIXTURE_EDGE_CASES_DIR,
  createDeterministicContext,
  loadSyntheticFixtureDirectory,
} from "./fixture-loader.js";

describe("Domain Mappers, Relational Rules, and Diagnostics", () => {
  it("determines assessment status factually without inventing approval/failure states", () => {
    expect(determineAssessmentStatus("2026-11-25", 15.5, "2026-12-09")).toBe(
      "graded",
    );
    expect(determineAssessmentStatus("2026-11-25", 6.0, "2026-12-09")).toBe(
      "graded",
    );
    expect(determineAssessmentStatus("2026-12-20", null, "2026-12-09")).toBe(
      "scheduled",
    );
    expect(determineAssessmentStatus("2026-11-20", null, "2026-12-09")).toBe(
      "pending_grade",
    );
    expect(determineAssessmentStatus("2026-12-20", null, undefined)).toBe(
      "undetermined",
    );
  });

  it("handles edge-case fixtures without aborting snapshot generation and produces explicit categorized diagnostics", () => {
    const edgeFiles = loadSyntheticFixtureDirectory(FIXTURE_EDGE_CASES_DIR);
    const result = buildVaultSnapshot(edgeFiles, createDeterministicContext());

    // Valid assessments in gestão (60% + 60% = 120%) remain in the snapshot despite invalid notes in other files.
    expect(result.snapshot.courses.map((c) => c.id)).toEqual([
      "contabilidade e sociedade",
      "gestão",
    ]);
    expect(result.snapshot.assessments).toHaveLength(2);

    const byCode = new Map(result.diagnostics.map((d) => [d.code, d]));

    expect(byCode.get("INVALID_WEIGHT")).toMatchObject({
      category: "invalid_data",
      field: "peso",
    });
    expect(byCode.get("INCOMPLETE_ASSESSMENT")).toMatchObject({
      category: "incomplete_data",
      field: "peso",
    });
    expect(byCode.get("MALFORMED_FRONTMATTER")).toMatchObject({
      category: "structural_error",
    });
    expect(byCode.get("AMBIGUOUS_SESSION_TYPE")).toMatchObject({
      category: "incomplete_data",
      field: "tipo",
    });
    expect(byCode.get("UNKNOWN_COURSE_FOLDER")).toMatchObject({
      category: "consistency_warning",
      path: "cadeira inexistente",
    });
    expect(byCode.get("MISSING_COURSE_REFERENCE")).toMatchObject({
      category: "invalid_data",
      field: "cadeira",
    });
    expect(byCode.get("COURSE_WEIGHT_SUM_OVER_100")).toMatchObject({
      category: "consistency_warning",
      courseId: "gestão",
    });

    const gestaoSummary = result.courseWeightSummaries.find(
      (s) => s.courseId === "gestão",
    );
    expect(gestaoSummary).toEqual({
      courseId: "gestão",
      assessmentCount: 2,
      totalWeightPercent: 120,
      status: "exceeds_100",
    });
  });

  it("rejects assessments and study sessions referencing a non-existent course even inside a valid course folder", () => {
    const files: RawVaultFile[] = [
      {
        path: "gestão/avaliação órfã.md",
        frontmatter: {
          cadeira: "economia imaginária",
          data_avaliacao: "2026-12-20",
          peso: "40%",
        },
      },
      {
        path: "gestão/estudo autónomo/prática de 08-12-2026 às 10h00.md",
        frontmatter: {
          cadeira: "economia imaginária",
          data: "2026-12-08",
          hora: "10:00",
        },
      },
    ];

    const result = buildVaultSnapshot(files, createDeterministicContext());

    expect(result.snapshot.assessments).toHaveLength(0);
    expect(result.snapshot.studySessions).toHaveLength(0);
    expect(
      result.diagnostics.filter((d) => d.code === "MISSING_COURSE_REFERENCE"),
    ).toHaveLength(2);
  });

  it("flags sum of weights under 100% as consistency_warning rather than a fatal error", () => {
    const files: RawVaultFile[] = [
      {
        path: "microeconomia/frequência parcial 35%.md",
        frontmatter: {
          cadeira: "microeconomia",
          data_avaliacao: new Date(Date.UTC(2026, 11, 22)),
          peso: 35,
          nota: null,
        },
      },
    ];

    const result = buildVaultSnapshot(files, createDeterministicContext());

    expect(result.snapshot.assessments).toHaveLength(1);
    expect(result.courseWeightSummaries).toEqual([
      {
        courseId: "microeconomia",
        assessmentCount: 1,
        totalWeightPercent: 35,
        status: "incomplete",
      },
    ]);
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        category: "consistency_warning",
        code: "COURSE_WEIGHT_SUM_UNDER_100",
        courseId: "microeconomia",
      }),
    );
  });

  it("flags conflicting session type, unresolved assessment links, and tied nextAction timestamps explicitly", () => {
    const files: RawVaultFile[] = [
      {
        path: "gestão/estudo autónomo/prática de 05-12-2026 às 10h00.md",
        frontmatter: {
          cadeira: "gestão",
          tipo: "revisão",
          data: "2026-12-05",
          hora: "10:00",
        },
      },
      {
        path: "gestão/estudo autónomo/revisão de 08-12-2026 às 15h00.md",
        frontmatter: {
          cadeira: "gestão",
          data: "2026-12-08",
          hora: "15:00",
          avaliacao: "[[gestão/avaliação inexistente 50%|avaliação inexistente 50%]]",
          proxima_acao: "Ação A",
        },
      },
      {
        path: "gestão/estudo autónomo/revisão de 08-12-2026 às 15h00 (2).md",
        frontmatter: {
          cadeira: "gestão",
          data: "2026-12-08",
          hora: "15:00",
          proxima_acao: "Ação B",
        },
      },
    ];

    const result = buildVaultSnapshot(files, createDeterministicContext());

    // Conflicting tipo vs filename is flagged and not guessed silently.
    expect(result.snapshot.studySessions).toHaveLength(2);
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        category: "consistency_warning",
        code: "AMBIGUOUS_SESSION_TYPE",
      }),
    );
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        category: "consistency_warning",
        code: "UNRESOLVED_ASSESSMENT_LINK",
      }),
    );
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        category: "consistency_warning",
        code: "AMBIGUOUS_NEXT_ACTION_ORDER",
        courseId: "gestão",
      }),
    );
    expect(result.allNextActions).toHaveLength(2);
    expect(result.snapshot.nextActions).toHaveLength(1);
  });
});
