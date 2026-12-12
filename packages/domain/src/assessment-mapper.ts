import type {
  Assessment,
  Course,
  CourseId,
  IsoDate,
} from "@academic-os/contracts";
import {
  resolveDocumentedCourseId,
  stripWikilinkWrapper,
  type CourseCatalog,
} from "./course-mapper.js";
import {
  normalizeYamlContentHash,
  normalizeYamlDate,
  normalizeYamlGrade,
  normalizeYamlString,
  normalizeYamlWeightPercent,
} from "./frontmatter-parser.js";
import { compareStringsDeterministic } from "./path-normalizer.js";
import type {
  AssessmentStatus,
  CourseWeightSummary,
  DomainDiagnostic,
  MappedAssessment,
} from "./types.js";
import type { ScannedNote } from "./vault-scanner.js";

const SESSION_SUBFOLDERS = new Set(["em aula", "estudo autónomo"]);

export function isAssessmentCandidate(
  note: ScannedNote,
  frontmatter: Readonly<Record<string, unknown>>,
): boolean {
  const inSessionFolder = note.subFolders.some((sf) =>
    SESSION_SUBFOLDERS.has(sf.toLowerCase()),
  );
  if (inSessionFolder) {
    return false;
  }

  return (
    Object.prototype.hasOwnProperty.call(frontmatter, "data_avaliacao") ||
    Object.prototype.hasOwnProperty.call(frontmatter, "peso")
  );
}

export function determineAssessmentStatus(
  dueDate: IsoDate,
  grade: number | null,
  referenceDate?: IsoDate,
): AssessmentStatus {
  if (grade !== null) {
    return "graded";
  }

  if (referenceDate === undefined) {
    return "undetermined";
  }

  return dueDate >= referenceDate ? "scheduled" : "pending_grade";
}

export interface AssessmentMappingOutcome {
  readonly mapped?: MappedAssessment;
  readonly diagnostics: readonly DomainDiagnostic[];
}

export function mapAssessmentNote(
  note: ScannedNote,
  frontmatter: Readonly<Record<string, unknown>>,
  catalog: CourseCatalog,
  courseMap: ReadonlyMap<CourseId, Course>,
  referenceDate?: IsoDate,
): AssessmentMappingOutcome {
  const diagnostics: DomainDiagnostic[] = [];
  let hasBlockingIssue = false;

  // 1. Resolve courseId and verify relational existence
  let courseId: CourseId | undefined;
  const rawCadeira = normalizeYamlString(frontmatter["cadeira"]);
  if (rawCadeira.status === "invalid") {
    diagnostics.push({
      category: "invalid_data",
      code: "AMBIGUOUS_YAML_VALUE",
      message: `Property "cadeira" in "${note.notePath}": ${rawCadeira.message}`,
      path: note.notePath,
      field: "cadeira",
    });
    hasBlockingIssue = true;
  } else if (rawCadeira.status === "ok") {
    const resolved = resolveDocumentedCourseId(rawCadeira.value, catalog);
    const cleanedLabel = stripWikilinkWrapper(rawCadeira.value);
    if (resolved === undefined || !courseMap.has(resolved)) {
      diagnostics.push({
        category: "invalid_data",
        code: "MISSING_COURSE_REFERENCE",
        message: `Assessment "${note.notePath}" references non-existent course "${cleanedLabel}"`,
        path: note.notePath,
        field: "cadeira",
      });
      hasBlockingIssue = true;
    } else {
      courseId = resolved;
      if (note.folderCourseId !== undefined && note.folderCourseId !== resolved) {
        diagnostics.push({
          category: "consistency_warning",
          code: "COURSE_FOLDER_MISMATCH",
          message: `Assessment "${note.notePath}" is inside folder "${note.folderCourseId}" but frontmatter "cadeira" specifies "${resolved}"`,
          path: note.notePath,
          courseId: resolved,
          field: "cadeira",
        });
      }
    }
  } else if (
    note.folderCourseId !== undefined &&
    courseMap.has(note.folderCourseId)
  ) {
    courseId = note.folderCourseId;
  } else {
    diagnostics.push({
      category: "invalid_data",
      code: "MISSING_COURSE_REFERENCE",
      message: `Assessment "${note.notePath}" does not belong to or reference any recognized course`,
      path: note.notePath,
      field: "cadeira",
    });
    hasBlockingIssue = true;
  }

  // 2. Due date (required)
  const parsedDate = normalizeYamlDate(frontmatter["data_avaliacao"]);
  let dueDate: IsoDate | undefined;
  if (parsedDate.status === "missing") {
    diagnostics.push({
      category: "incomplete_data",
      code: "INCOMPLETE_ASSESSMENT",
      message: `Assessment "${note.notePath}" is missing required property "data_avaliacao"`,
      path: note.notePath,
      ...(courseId !== undefined ? { courseId } : {}),
      field: "data_avaliacao",
    });
    hasBlockingIssue = true;
  } else if (parsedDate.status === "invalid") {
    diagnostics.push({
      category: "invalid_data",
      code: "INVALID_DATE",
      message: `Assessment "${note.notePath}" has invalid "data_avaliacao": ${parsedDate.message}`,
      path: note.notePath,
      ...(courseId !== undefined ? { courseId } : {}),
      field: "data_avaliacao",
    });
    hasBlockingIssue = true;
  } else {
    dueDate = parsedDate.value;
  }

  // 3. Weight percent (required)
  const parsedWeight = normalizeYamlWeightPercent(frontmatter["peso"]);
  let weightPercent: number | undefined;
  if (parsedWeight.status === "missing") {
    diagnostics.push({
      category: "incomplete_data",
      code: "INCOMPLETE_ASSESSMENT",
      message: `Assessment "${note.notePath}" is missing required property "peso"`,
      path: note.notePath,
      ...(courseId !== undefined ? { courseId } : {}),
      field: "peso",
    });
    hasBlockingIssue = true;
  } else if (parsedWeight.status === "invalid") {
    diagnostics.push({
      category: "invalid_data",
      code: "INVALID_WEIGHT",
      message: `Assessment "${note.notePath}" has invalid "peso": ${parsedWeight.message}`,
      path: note.notePath,
      ...(courseId !== undefined ? { courseId } : {}),
      field: "peso",
    });
    hasBlockingIssue = true;
  } else {
    weightPercent = parsedWeight.value;
  }

  // 4. Grade (optional, null when absent)
  const parsedGrade = normalizeYamlGrade(frontmatter["nota"]);
  let grade: number | null = null;
  if (parsedGrade.status === "invalid") {
    diagnostics.push({
      category: "invalid_data",
      code: "INVALID_GRADE",
      message: `Assessment "${note.notePath}" has invalid "nota": ${parsedGrade.message}`,
      path: note.notePath,
      ...(courseId !== undefined ? { courseId } : {}),
      field: "nota",
    });
    hasBlockingIssue = true;
  } else if (parsedGrade.status === "ok") {
    grade = parsedGrade.value;
  }

  // 5. Optional contentHash
  const parsedHash = normalizeYamlContentHash(note.rawFile.contentHash);
  let contentHash: Assessment["contentHash"];
  if (parsedHash.status === "invalid") {
    diagnostics.push({
      category: "invalid_data",
      code: "INVALID_CONTENT_HASH",
      message: `Assessment "${note.notePath}" has invalid contentHash: ${parsedHash.message}`,
      path: note.notePath,
      ...(courseId !== undefined ? { courseId } : {}),
      field: "contentHash",
    });
    hasBlockingIssue = true;
  } else if (parsedHash.status === "ok") {
    contentHash = parsedHash.value;
  }

  if (
    hasBlockingIssue ||
    courseId === undefined ||
    dueDate === undefined ||
    weightPercent === undefined
  ) {
    return { diagnostics };
  }

  const assessment: Assessment = {
    notePath: note.notePath,
    title: note.title,
    courseId,
    dueDate,
    weightPercent,
    grade,
    ...(contentHash !== undefined ? { contentHash } : {}),
  };

  const status = determineAssessmentStatus(dueDate, grade, referenceDate);

  return {
    mapped: { assessment, status },
    diagnostics,
  };
}

export interface CourseWeightAnalysisResult {
  readonly summaries: readonly CourseWeightSummary[];
  readonly diagnostics: readonly DomainDiagnostic[];
}

function roundWeight(value: number): number {
  return Math.round(value * 1000) / 1000;
}

export function analyzeCourseWeights(
  courses: readonly Course[],
  assessments: readonly MappedAssessment[],
): CourseWeightAnalysisResult {
  const summaries: CourseWeightSummary[] = [];
  const diagnostics: DomainDiagnostic[] = [];

  const byCourse = new Map<CourseId, MappedAssessment[]>();
  for (const course of courses) {
    byCourse.set(course.id, []);
  }
  for (const item of assessments) {
    const list = byCourse.get(item.assessment.courseId);
    if (list !== undefined) {
      list.push(item);
    }
  }

  const sortedCourseIds = [...byCourse.keys()].sort(compareStringsDeterministic);
  for (const courseId of sortedCourseIds) {
    const list = byCourse.get(courseId) ?? [];
    const total = roundWeight(
      list.reduce((sum, item) => sum + item.assessment.weightPercent, 0),
    );

    let status: CourseWeightSummary["status"];
    if (list.length === 0) {
      status = "none";
    } else if (Math.abs(total - 100) < 1e-6) {
      status = "complete";
    } else if (total < 100) {
      status = "incomplete";
      diagnostics.push({
        category: "consistency_warning",
        code: "COURSE_WEIGHT_SUM_UNDER_100",
        message: `Course "${courseId}" has assessment weight sum of ${total}% (< 100%); remaining assessments may not yet be configured`,
        courseId,
      });
    } else {
      status = "exceeds_100";
      diagnostics.push({
        category: "consistency_warning",
        code: "COURSE_WEIGHT_SUM_OVER_100",
        message: `Course "${courseId}" has assessment weight sum of ${total}% (> 100%)`,
        courseId,
      });
    }

    summaries.push({
      courseId,
      assessmentCount: list.length,
      totalWeightPercent: total,
      status,
    });
  }

  return { summaries, diagnostics };
}
