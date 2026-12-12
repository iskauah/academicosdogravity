import type {
  Course,
  CourseId,
  IsoDate,
  StudySession,
  StudySessionLocation,
  StudySessionType,
  Time24h,
  VaultPath,
} from "@academic-os/contracts";
import {
  resolveDocumentedCourseId,
  stripWikilinkWrapper,
  type CourseCatalog,
} from "./course-mapper.js";
import {
  normalizeAssessmentWikilink,
  normalizeYamlContentHash,
  normalizeYamlDate,
  normalizeYamlString,
  normalizeYamlTime,
} from "./frontmatter-parser.js";
import { normalizeUnicodeNfc } from "./path-normalizer.js";
import type { DomainDiagnostic } from "./types.js";
import type { ScannedNote } from "./vault-scanner.js";

const LOCATION_BY_LOWER = new Map<string, StudySessionLocation>([
  ["em aula", "em aula"],
  ["estudo autónomo", "estudo autónomo"],
]);

// Multi-word types checked before single-word types to avoid prefix ambiguity.
const ORDERED_SESSION_TYPES: readonly StudySessionType[] = [
  "recuperação ativa",
  "aprendizagem",
  "revisão",
  "prática",
];

const SESSION_TYPE_BY_LOWER = new Map<string, StudySessionType>(
  ORDERED_SESSION_TYPES.map((t) => [t.toLowerCase(), t]),
);

function detectLocationFromSubfolders(
  subFolders: readonly string[],
): StudySessionLocation | undefined {
  for (const folder of subFolders) {
    const matched = LOCATION_BY_LOWER.get(
      normalizeUnicodeNfc(folder).trim().toLowerCase(),
    );
    if (matched !== undefined) {
      return matched;
    }
  }
  return undefined;
}

function detectSessionTypeFromTitle(title: string): StudySessionType | undefined {
  const normalizedTitle = normalizeUnicodeNfc(title).trim().toLowerCase();
  for (const sessionType of ORDERED_SESSION_TYPES) {
    if (
      normalizedTitle === sessionType ||
      normalizedTitle.startsWith(`${sessionType} `)
    ) {
      return sessionType;
    }
  }
  return undefined;
}

export function isStudySessionCandidate(
  note: ScannedNote,
  frontmatter: Readonly<Record<string, unknown>>,
): boolean {
  if (detectLocationFromSubfolders(note.subFolders) !== undefined) {
    return true;
  }

  const hasData = Object.prototype.hasOwnProperty.call(frontmatter, "data");
  const hasSessionMarker =
    Object.prototype.hasOwnProperty.call(frontmatter, "hora") ||
    Object.prototype.hasOwnProperty.call(frontmatter, "proxima_acao") ||
    Object.prototype.hasOwnProperty.call(frontmatter, "materia") ||
    Object.prototype.hasOwnProperty.call(frontmatter, "tipo");

  return hasData && hasSessionMarker;
}

export interface StudySessionMappingOutcome {
  readonly session?: StudySession;
  readonly diagnostics: readonly DomainDiagnostic[];
}

export function mapStudySessionNote(
  note: ScannedNote,
  frontmatter: Readonly<Record<string, unknown>>,
  catalog: CourseCatalog,
  courseMap: ReadonlyMap<CourseId, Course>,
): StudySessionMappingOutcome {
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
        message: `Study session "${note.notePath}" references non-existent course "${cleanedLabel}"`,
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
          message: `Study session "${note.notePath}" is inside folder "${note.folderCourseId}" but frontmatter "cadeira" specifies "${resolved}"`,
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
      message: `Study session "${note.notePath}" does not belong to or reference any recognized course`,
      path: note.notePath,
      field: "cadeira",
    });
    hasBlockingIssue = true;
  }

  // 2. Location ("em aula" | "estudo autónomo")
  let location = detectLocationFromSubfolders(note.subFolders);
  if (location === undefined) {
    const rawLocation = normalizeYamlString(
      frontmatter["onde"] ?? frontmatter["localizacao"],
    );
    if (rawLocation.status === "ok") {
      const matched = LOCATION_BY_LOWER.get(rawLocation.value.toLowerCase());
      if (matched !== undefined) {
        location = matched;
      } else {
        diagnostics.push({
          category: "invalid_data",
          code: "AMBIGUOUS_YAML_VALUE",
          message: `Study session "${note.notePath}" has unsupported location "${rawLocation.value}"`,
          path: note.notePath,
          ...(courseId !== undefined ? { courseId } : {}),
          field: "onde",
        });
        hasBlockingIssue = true;
      }
    } else if (rawLocation.status === "invalid") {
      diagnostics.push({
        category: "invalid_data",
        code: "AMBIGUOUS_YAML_VALUE",
        message: `Study session "${note.notePath}" has invalid location value: ${rawLocation.message}`,
        path: note.notePath,
        ...(courseId !== undefined ? { courseId } : {}),
        field: "onde",
      });
      hasBlockingIssue = true;
    } else {
      diagnostics.push({
        category: "incomplete_data",
        code: "INCOMPLETE_STUDY_SESSION",
        message: `Study session "${note.notePath}" has no determinable location ("em aula" or "estudo autónomo")`,
        path: note.notePath,
        ...(courseId !== undefined ? { courseId } : {}),
        field: "location",
      });
      hasBlockingIssue = true;
    }
  }

  // 3. Session type (from explicit "tipo" or documented filename prefix — never guessed!)
  const titleType = detectSessionTypeFromTitle(note.title);
  const rawTipo = normalizeYamlString(frontmatter["tipo"]);
  let sessionType: StudySessionType | undefined;

  if (rawTipo.status === "invalid") {
    diagnostics.push({
      category: "invalid_data",
      code: "AMBIGUOUS_SESSION_TYPE",
      message: `Study session "${note.notePath}" has invalid "tipo": ${rawTipo.message}`,
      path: note.notePath,
      ...(courseId !== undefined ? { courseId } : {}),
      field: "tipo",
    });
    hasBlockingIssue = true;
  } else if (rawTipo.status === "ok") {
    const matchedTipo = SESSION_TYPE_BY_LOWER.get(rawTipo.value.toLowerCase());
    if (matchedTipo === undefined) {
      diagnostics.push({
        category: "invalid_data",
        code: "AMBIGUOUS_SESSION_TYPE",
        message: `Study session "${note.notePath}" declares unknown session type "${rawTipo.value}"`,
        path: note.notePath,
        ...(courseId !== undefined ? { courseId } : {}),
        field: "tipo",
      });
      hasBlockingIssue = true;
    } else if (titleType !== undefined && titleType !== matchedTipo) {
      diagnostics.push({
        category: "consistency_warning",
        code: "AMBIGUOUS_SESSION_TYPE",
        message: `Study session "${note.notePath}" has conflicting session type: filename implies "${titleType}" while frontmatter "tipo" declares "${matchedTipo}"`,
        path: note.notePath,
        ...(courseId !== undefined ? { courseId } : {}),
        field: "tipo",
      });
      hasBlockingIssue = true;
    } else {
      sessionType = matchedTipo;
    }
  } else if (titleType !== undefined) {
    sessionType = titleType;
  } else {
    diagnostics.push({
      category: "incomplete_data",
      code: "AMBIGUOUS_SESSION_TYPE",
      message: `Study session "${note.notePath}" has no determinable session type (neither filename prefix nor frontmatter "tipo")`,
      path: note.notePath,
      ...(courseId !== undefined ? { courseId } : {}),
      field: "tipo",
    });
    hasBlockingIssue = true;
  }

  // 4. Date (required)
  const parsedDate = normalizeYamlDate(frontmatter["data"]);
  let date: IsoDate | undefined;
  if (parsedDate.status === "missing") {
    diagnostics.push({
      category: "incomplete_data",
      code: "INCOMPLETE_STUDY_SESSION",
      message: `Study session "${note.notePath}" is missing required property "data"`,
      path: note.notePath,
      ...(courseId !== undefined ? { courseId } : {}),
      field: "data",
    });
    hasBlockingIssue = true;
  } else if (parsedDate.status === "invalid") {
    diagnostics.push({
      category: "invalid_data",
      code: "INVALID_DATE",
      message: `Study session "${note.notePath}" has invalid "data": ${parsedDate.message}`,
      path: note.notePath,
      ...(courseId !== undefined ? { courseId } : {}),
      field: "data",
    });
    hasBlockingIssue = true;
  } else {
    date = parsedDate.value;
  }

  // 5. Optional time ("hora")
  const parsedTime = normalizeYamlTime(frontmatter["hora"]);
  let time: Time24h | undefined;
  if (parsedTime.status === "invalid") {
    diagnostics.push({
      category: "invalid_data",
      code: "INVALID_TIME",
      message: `Study session "${note.notePath}" has invalid "hora": ${parsedTime.message}`,
      path: note.notePath,
      ...(courseId !== undefined ? { courseId } : {}),
      field: "hora",
    });
    hasBlockingIssue = true;
  } else if (parsedTime.status === "ok") {
    time = parsedTime.value;
  }

  // 6. Optional topic ("materia")
  const parsedTopic = normalizeYamlString(frontmatter["materia"]);
  let topic: string | undefined;
  if (parsedTopic.status === "invalid") {
    diagnostics.push({
      category: "invalid_data",
      code: "AMBIGUOUS_YAML_VALUE",
      message: `Study session "${note.notePath}" has invalid "materia": ${parsedTopic.message}`,
      path: note.notePath,
      ...(courseId !== undefined ? { courseId } : {}),
      field: "materia",
    });
    hasBlockingIssue = true;
  } else if (parsedTopic.status === "ok") {
    topic = parsedTopic.value;
  }

  // 7. Optional linked assessment ("avaliacao")
  const parsedAssessmentPath = normalizeAssessmentWikilink(
    frontmatter["avaliacao"],
    courseId,
  );
  let assessmentPath: VaultPath | undefined;
  if (parsedAssessmentPath.status === "invalid") {
    diagnostics.push({
      category: "invalid_data",
      code: "AMBIGUOUS_YAML_VALUE",
      message: `Study session "${note.notePath}" has invalid "avaliacao" link: ${parsedAssessmentPath.message}`,
      path: note.notePath,
      ...(courseId !== undefined ? { courseId } : {}),
      field: "avaliacao",
    });
    hasBlockingIssue = true;
  } else if (parsedAssessmentPath.status === "ok") {
    assessmentPath = parsedAssessmentPath.value;
  }

  // 8. Optional nextAction ("proxima_acao")
  const parsedNextAction = normalizeYamlString(frontmatter["proxima_acao"]);
  let nextAction: string | undefined;
  if (parsedNextAction.status === "invalid") {
    diagnostics.push({
      category: "invalid_data",
      code: "AMBIGUOUS_YAML_VALUE",
      message: `Study session "${note.notePath}" has invalid "proxima_acao": ${parsedNextAction.message}`,
      path: note.notePath,
      ...(courseId !== undefined ? { courseId } : {}),
      field: "proxima_acao",
    });
    hasBlockingIssue = true;
  } else if (parsedNextAction.status === "ok") {
    nextAction = parsedNextAction.value;
  }

  // 9. Optional contentHash
  const parsedHash = normalizeYamlContentHash(note.rawFile.contentHash);
  let contentHash: StudySession["contentHash"];
  if (parsedHash.status === "invalid") {
    diagnostics.push({
      category: "invalid_data",
      code: "INVALID_CONTENT_HASH",
      message: `Study session "${note.notePath}" has invalid contentHash: ${parsedHash.message}`,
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
    location === undefined ||
    sessionType === undefined ||
    date === undefined
  ) {
    return { diagnostics };
  }

  const session: StudySession = {
    notePath: note.notePath,
    title: note.title,
    courseId,
    sessionType,
    location,
    date,
    ...(time !== undefined ? { time } : {}),
    ...(topic !== undefined ? { topic } : {}),
    ...(assessmentPath !== undefined ? { assessmentPath } : {}),
    ...(nextAction !== undefined ? { nextAction } : {}),
    ...(contentHash !== undefined ? { contentHash } : {}),
  };

  return { session, diagnostics };
}
