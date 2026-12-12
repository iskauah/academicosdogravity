import type { CourseId, VaultPath } from "@academic-os/contracts";
import {
  resolveDocumentedCourseId,
  type CourseCatalog,
} from "./course-mapper.js";
import {
  compareStringsDeterministic,
  getBasename,
  getBasenameWithoutMd,
  getPathSegments,
  isMarkdownFilePath,
  normalizeVaultPath,
} from "./path-normalizer.js";
import type { DomainDiagnostic, RawVaultFile } from "./types.js";

const EXCLUDED_TOP_LEVEL_FOLDERS = new Set(["templates", "excalidraw"]);
const EXCLUDED_SUBFOLDERS = new Set(["anexos"]);

export interface ScannedNote {
  readonly notePath: VaultPath;
  readonly title: string;
  readonly topLevelFolder: string | undefined;
  readonly subFolders: readonly string[];
  readonly folderCourseId: CourseId | undefined;
  readonly rawFile: RawVaultFile;
}

export interface VaultScanResult {
  readonly notes: readonly ScannedNote[];
  readonly candidateCourseFolders: readonly string[];
  readonly diagnostics: readonly DomainDiagnostic[];
}

export function scanVaultFiles(
  files: readonly RawVaultFile[],
  catalog: CourseCatalog,
): VaultScanResult {
  const diagnostics: DomainDiagnostic[] = [];
  const normalizedEntries: Array<{
    readonly notePath: VaultPath;
    readonly rawFile: RawVaultFile;
  }> = [];

  for (const file of files) {
    const normalized = normalizeVaultPath(file.path);
    if (!normalized.ok) {
      diagnostics.push(normalized.diagnostic);
      continue;
    }
    normalizedEntries.push({
      notePath: normalized.path,
      rawFile: file,
    });
  }

  // Sort before deduplication so behavior is 100% deterministic regardless of input order.
  normalizedEntries.sort((a, b) =>
    compareStringsDeterministic(a.notePath, b.notePath),
  );

  const seenPaths = new Set<VaultPath>();
  const notes: ScannedNote[] = [];
  const candidateFolders = new Set<string>();

  for (const entry of normalizedEntries) {
    const { notePath, rawFile } = entry;

    if (seenPaths.has(notePath)) {
      diagnostics.push({
        category: "structural_error",
        code: "DUPLICATE_NOTE_PATH",
        message: `Duplicate normalized vault path "${notePath}" was skipped`,
        path: notePath,
      });
      continue;
    }
    seenPaths.add(notePath);

    const segments = getPathSegments(notePath);
    const basename = getBasename(notePath);
    const lowerSegments = segments.map((s) => s.toLowerCase());
    const topFolder = segments.length > 1 ? segments[0] : undefined;
    const topFolderLower = topFolder?.toLowerCase();

    if (segments.some((segment) => segment.startsWith("."))) {
      diagnostics.push({
        category: "ignored_note",
        code: "EXCLUDED_SYSTEM_PATH",
        message: `System or hidden path "${notePath}" was intentionally excluded`,
        path: notePath,
      });
      continue;
    }

    if (topFolderLower === "templates") {
      diagnostics.push({
        category: "ignored_note",
        code: "EXCLUDED_TEMPLATE",
        message: `Template file "${notePath}" was intentionally excluded`,
        path: notePath,
      });
      continue;
    }

    if (
      topFolderLower !== undefined &&
      EXCLUDED_TOP_LEVEL_FOLDERS.has(topFolderLower)
    ) {
      diagnostics.push({
        category: "ignored_note",
        code: "EXCLUDED_SYSTEM_PATH",
        message: `Excluded utility folder file "${notePath}" was intentionally ignored`,
        path: notePath,
      });
      continue;
    }

    if (
      lowerSegments.slice(0, -1).some((seg) => EXCLUDED_SUBFOLDERS.has(seg)) ||
      basename.toLowerCase().endsWith(".excalidraw.md")
    ) {
      diagnostics.push({
        category: "ignored_note",
        code: "EXCLUDED_ATTACHMENT",
        message: `Attachment or drawing file "${notePath}" was intentionally excluded`,
        path: notePath,
      });
      continue;
    }

    if (!isMarkdownFilePath(notePath)) {
      diagnostics.push({
        category: "ignored_note",
        code: "NON_MARKDOWN_FILE",
        message: `Non-Markdown file "${notePath}" was intentionally excluded`,
        path: notePath,
      });
      continue;
    }

    if (basename.startsWith("_Index_of_")) {
      diagnostics.push({
        category: "ignored_note",
        code: "EXCLUDED_INDEX_NOTE",
        message: `Generated index note "${notePath}" was intentionally excluded`,
        path: notePath,
      });
      continue;
    }

    if (topFolder === undefined) {
      diagnostics.push({
        category: "ignored_note",
        code: "IGNORED_NON_ACADEMIC_NOTE",
        message: `Root-level note "${notePath}" does not belong to a course folder and was intentionally ignored`,
        path: notePath,
      });
      continue;
    }

    candidateFolders.add(topFolder);
    const folderCourseId = resolveDocumentedCourseId(topFolder, catalog);
    const subFolders = segments.slice(1, -1);

    notes.push({
      notePath,
      title: getBasenameWithoutMd(notePath),
      topLevelFolder: topFolder,
      subFolders,
      folderCourseId,
      rawFile,
    });
  }

  return {
    notes,
    candidateCourseFolders: [...candidateFolders].sort(
      compareStringsDeterministic,
    ),
    diagnostics,
  };
}
