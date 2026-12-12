import {
  PROTOCOL_VERSION,
  VaultSnapshotSchema,
  type StudySession,
  type VaultPath,
} from "@academic-os/contracts";
import {
  analyzeCourseWeights,
  isAssessmentCandidate,
  mapAssessmentNote,
} from "./assessment-mapper.js";
import {
  createCourseCatalog,
  mapCoursesFromFolders,
} from "./course-mapper.js";
import { extractFrontmatter } from "./frontmatter-parser.js";
import { mapNextActions } from "./next-action-mapper.js";
import { compareStringsDeterministic } from "./path-normalizer.js";
import {
  isStudySessionCandidate,
  mapStudySessionNote,
} from "./study-session-mapper.js";
import type {
  DomainDiagnostic,
  MappedAssessment,
  RawVaultFile,
  SnapshotBuildContext,
  SnapshotBuildResult,
} from "./types.js";
import { scanVaultFiles } from "./vault-scanner.js";

function sortDiagnosticsDeterministically(
  diagnostics: readonly DomainDiagnostic[],
): DomainDiagnostic[] {
  return [...diagnostics].sort((a, b) => {
    const byPath = compareStringsDeterministic(a.path ?? "", b.path ?? "");
    if (byPath !== 0) return byPath;

    const byCourse = compareStringsDeterministic(
      a.courseId ?? "",
      b.courseId ?? "",
    );
    if (byCourse !== 0) return byCourse;

    const byCategory = compareStringsDeterministic(a.category, b.category);
    if (byCategory !== 0) return byCategory;

    const byCode = compareStringsDeterministic(a.code, b.code);
    if (byCode !== 0) return byCode;

    const byField = compareStringsDeterministic(a.field ?? "", b.field ?? "");
    if (byField !== 0) return byField;

    return compareStringsDeterministic(a.message, b.message);
  });
}

export function buildVaultSnapshot(
  files: readonly RawVaultFile[],
  context: SnapshotBuildContext,
): SnapshotBuildResult {
  const catalog = createCourseCatalog(context.knownCourses);
  const scan = scanVaultFiles(files, catalog);
  const courseMapping = mapCoursesFromFolders(
    scan.candidateCourseFolders,
    catalog,
  );

  const diagnostics: DomainDiagnostic[] = [
    ...scan.diagnostics,
    ...courseMapping.diagnostics,
  ];

  const mappedAssessments: MappedAssessment[] = [];
  const studySessions: StudySession[] = [];

  for (const note of scan.notes) {
    const parsedFrontmatter = extractFrontmatter(note.rawFile, note.notePath);
    if (parsedFrontmatter.diagnostics.length > 0) {
      diagnostics.push(...parsedFrontmatter.diagnostics);
    }

    if (!parsedFrontmatter.ok) {
      continue;
    }

    const fm = parsedFrontmatter.properties;
    const isAssessment = isAssessmentCandidate(note, fm);
    const isSession = !isAssessment && isStudySessionCandidate(note, fm);

    if (isAssessment) {
      const outcome = mapAssessmentNote(
        note,
        fm,
        catalog,
        courseMapping.courseMap,
        context.referenceDate,
      );
      diagnostics.push(...outcome.diagnostics);
      if (outcome.mapped !== undefined) {
        mappedAssessments.push(outcome.mapped);
      }
      continue;
    }

    if (isSession) {
      const outcome = mapStudySessionNote(
        note,
        fm,
        catalog,
        courseMapping.courseMap,
      );
      diagnostics.push(...outcome.diagnostics);
      if (outcome.session !== undefined) {
        studySessions.push(outcome.session);
      }
      continue;
    }

    diagnostics.push({
      category: "ignored_note",
      code: "IGNORED_NON_ACADEMIC_NOTE",
      message: `Markdown note "${note.notePath}" is neither an assessment nor a study session and was intentionally ignored`,
      path: note.notePath,
      ...(note.folderCourseId !== undefined
        ? { courseId: note.folderCourseId }
        : {}),
    });
  }

  // Deterministic ordering before relational analysis and contract validation
  mappedAssessments.sort((a, b) => {
    const byDate = compareStringsDeterministic(
      a.assessment.dueDate,
      b.assessment.dueDate,
    );
    if (byDate !== 0) return byDate;
    const byCourse = compareStringsDeterministic(
      a.assessment.courseId,
      b.assessment.courseId,
    );
    if (byCourse !== 0) return byCourse;
    return compareStringsDeterministic(
      a.assessment.notePath,
      b.assessment.notePath,
    );
  });

  studySessions.sort((a, b) => {
    const byDate = compareStringsDeterministic(a.date, b.date);
    if (byDate !== 0) return byDate;
    const byTime = compareStringsDeterministic(a.time ?? "", b.time ?? "");
    if (byTime !== 0) return byTime;
    const byCourse = compareStringsDeterministic(a.courseId, b.courseId);
    if (byCourse !== 0) return byCourse;
    return compareStringsDeterministic(a.notePath, b.notePath);
  });

  // Relational check: validate study session assessmentPath links against recognized assessments
  const assessmentPaths = new Set<VaultPath>(
    mappedAssessments.map((item) => item.assessment.notePath),
  );
  for (const session of studySessions) {
    if (
      session.assessmentPath !== undefined &&
      !assessmentPaths.has(session.assessmentPath)
    ) {
      diagnostics.push({
        category: "consistency_warning",
        code: "UNRESOLVED_ASSESSMENT_LINK",
        message: `Study session "${session.notePath}" links to assessment "${session.assessmentPath}" which was not found among valid assessments`,
        path: session.notePath,
        courseId: session.courseId,
        field: "avaliacao",
      });
    }
  }

  // Relational check: per-course weight sum analysis (non-100% is consistency warning, not fatal error)
  const weightAnalysis = analyzeCourseWeights(
    courseMapping.courses,
    mappedAssessments,
  );
  diagnostics.push(...weightAnalysis.diagnostics);

  // Next action extraction (latest per course + all actions + tie diagnostics)
  const nextActionsMapping = mapNextActions(studySessions);
  diagnostics.push(...nextActionsMapping.diagnostics);

  const rawSnapshot = {
    type: "vault.snapshot" as const,
    protocolVersion: PROTOCOL_VERSION,
    messageId: context.messageId,
    ...(context.operationId !== undefined
      ? { operationId: context.operationId }
      : {}),
    timestamp: context.timestamp,
    snapshotId: context.snapshotId,
    sequence: context.sequence,
    vault: {
      ...context.vault,
      noteCount: scan.notes.length,
    },
    courses: [...courseMapping.courses],
    assessments: mappedAssessments.map((item) => item.assessment),
    studySessions,
    nextActions: [...nextActionsMapping.latestByCourse],
  };

  // Validate against @academic-os/contracts so only contract-valid snapshots leave the domain engine.
  const snapshot = VaultSnapshotSchema.parse(rawSnapshot);

  return {
    snapshot,
    assessments: mappedAssessments,
    courseWeightSummaries: weightAnalysis.summaries,
    allNextActions: nextActionsMapping.allActions,
    diagnostics: sortDiagnosticsDeterministically(diagnostics),
  };
}
