import type { Course, CourseId } from "@academic-os/contracts";
import {
  compareStringsDeterministic,
  normalizeUnicodeNfc,
} from "./path-normalizer.js";
import type { DomainDiagnostic } from "./types.js";

export const DOCUMENTED_COURSES = [
  "contabilidade e sociedade",
  "contabilidade financeira i",
  "gestão",
  "introdução ao direito",
  "matemática aplicada",
  "microeconomia",
] as const;

export type DocumentedCourseId = (typeof DOCUMENTED_COURSES)[number];

export interface CourseCatalog {
  readonly canonicalByNormalized: ReadonlyMap<string, CourseId>;
  readonly allIds: readonly CourseId[];
}

export function stripWikilinkWrapper(raw: string): string {
  const nfc = normalizeUnicodeNfc(raw).trim();
  if (nfc.startsWith("[[") && nfc.endsWith("]]")) {
    const inner = nfc.slice(2, -2);
    const pipeIndex = inner.indexOf("|");
    const target = pipeIndex >= 0 ? inner.slice(0, pipeIndex) : inner;
    const hashIndex = target.indexOf("#");
    return (hashIndex >= 0 ? target.slice(0, hashIndex) : target).trim();
  }
  return nfc;
}

export function normalizeCourseKey(raw: string): string {
  return stripWikilinkWrapper(raw).normalize("NFC").trim().toLowerCase();
}

export function createCourseCatalog(
  knownCourses: readonly string[] = DOCUMENTED_COURSES,
): CourseCatalog {
  const map = new Map<string, CourseId>();
  const uniqueIds: CourseId[] = [];

  for (const rawCourse of knownCourses) {
    const canonical = normalizeUnicodeNfc(rawCourse).trim();
    if (canonical.length === 0) {
      continue;
    }
    const key = canonical.toLowerCase();
    if (!map.has(key)) {
      map.set(key, canonical);
      uniqueIds.push(canonical);
    }
  }

  uniqueIds.sort(compareStringsDeterministic);
  return {
    canonicalByNormalized: map,
    allIds: uniqueIds,
  };
}

export function resolveDocumentedCourseId(
  rawValue: string,
  catalog: CourseCatalog,
): CourseId | undefined {
  const key = normalizeCourseKey(rawValue);
  return catalog.canonicalByNormalized.get(key);
}

export interface CourseMappingResult {
  readonly courses: readonly Course[];
  readonly courseMap: ReadonlyMap<CourseId, Course>;
  readonly diagnostics: readonly DomainDiagnostic[];
}

export function mapCoursesFromFolders(
  topLevelFolders: readonly string[],
  catalog: CourseCatalog,
): CourseMappingResult {
  const courseMap = new Map<CourseId, Course>();
  const diagnostics: DomainDiagnostic[] = [];
  const seenUnknownFolders = new Set<string>();

  const sortedFolders = [...new Set(topLevelFolders)].sort(
    compareStringsDeterministic,
  );

  for (const folder of sortedFolders) {
    const resolved = resolveDocumentedCourseId(folder, catalog);
    if (resolved !== undefined) {
      if (!courseMap.has(resolved)) {
        courseMap.set(resolved, {
          id: resolved,
          name: resolved,
          folderPath: resolved,
        });
      }
    } else if (!seenUnknownFolders.has(folder)) {
      seenUnknownFolders.add(folder);
      diagnostics.push({
        category: "consistency_warning",
        code: "UNKNOWN_COURSE_FOLDER",
        message: `Top-level folder "${folder}" is not among the documented curricular units`,
        path: folder,
      });
    }
  }

  const courses = [...courseMap.values()].sort((a, b) =>
    compareStringsDeterministic(a.id, b.id),
  );

  return { courses, courseMap, diagnostics };
}
