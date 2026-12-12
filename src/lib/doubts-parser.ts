import type {
  CourseId,
  IsoDate,
  StudySession,
  Time24h,
  VaultPath,
} from "@academic-os/contracts";
import type { DoubtStatus, StudyMarkerKind, VaultDoubtItem } from "./types";

export interface RawMarkdownSource {
  readonly notePath: VaultPath;
  readonly rawContent: string;
  readonly courseId?: CourseId;
  readonly title?: string;
  readonly sessionDate?: IsoDate;
  readonly sessionTime?: Time24h;
  readonly topic?: string;
}

const CHECKBOX_TASK_REGEX = /^\s*[-*]\s+\[([ xX])\]\s+(.+?)\s*$/;
const DOUBT_TAG_REGEX = /(?:^|\s)#d[uú]vida(?=$|\s|[.,;:!?])/i;
const FLASHCARD_PREFIX_REGEX = /^FC:\s*(.+)$/i;
const ERROR_PREFIX_REGEX = /^ERRO:\s*(.+)$/i;

function stripFrontmatter(rawContent: string): {
  readonly bodyLines: readonly string[];
  readonly lineOffset: number;
} {
  const normalized = rawContent.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  if (lines[0]?.trim() !== "---") {
    return { bodyLines: lines, lineOffset: 0 };
  }

  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i]?.trim() === "---") {
      return {
        bodyLines: lines.slice(i + 1),
        lineOffset: i + 1,
      };
    }
  }

  return { bodyLines: lines, lineOffset: 0 };
}

function cleanDoubtText(rawTaskText: string): string {
  return rawTaskText
    .replace(/(?:^|\s)#d[uú]vida(?=$|\s|[.,;:!?])/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function getBasenameWithoutMd(notePath: string): string {
  const segments = notePath.split("/");
  const last = segments[segments.length - 1] ?? notePath;
  return last.toLowerCase().endsWith(".md") ? last.slice(0, -3) : last;
}

function resolveCourseIdFromPath(
  notePath: VaultPath,
  knownCourseIds: ReadonlySet<CourseId>,
): CourseId | undefined {
  const firstSegment = notePath.split("/")[0]?.normalize("NFC").trim().toLowerCase();
  if (firstSegment !== undefined && knownCourseIds.has(firstSegment)) {
    return firstSegment;
  }
  return undefined;
}

function classifyTaskMarker(
  rawTaskText: string,
): { readonly kind: StudyMarkerKind; readonly cleanText: string } | null {
  const nfcText = rawTaskText.normalize("NFC").trim();

  if (DOUBT_TAG_REGEX.test(nfcText)) {
    const cleaned = cleanDoubtText(nfcText);
    if (cleaned.length > 0) {
      return { kind: "doubt", cleanText: cleaned };
    }
    return null;
  }

  const errorMatch = ERROR_PREFIX_REGEX.exec(nfcText);
  if (errorMatch?.[1] !== undefined && errorMatch[1].trim().length > 0) {
    return { kind: "error", cleanText: errorMatch[1].trim() };
  }

  const fcMatch = FLASHCARD_PREFIX_REGEX.exec(nfcText);
  if (fcMatch?.[1] !== undefined && fcMatch[1].trim().length > 0) {
    return { kind: "flashcard", cleanText: fcMatch[1].trim() };
  }

  return null;
}

/**
 * Pure, read-only extraction of Obsidian study markers (#dúvida, ERRO:, FC:)
 * from Markdown vault notes without altering any source files.
 */
export function extractVaultStudyMarkers(
  sources: readonly RawMarkdownSource[],
  sessionsByPath: ReadonlyMap<VaultPath, StudySession>,
  knownCourseIds: ReadonlySet<CourseId>,
): {
  readonly doubts: readonly VaultDoubtItem[];
  readonly allMarkers: readonly VaultDoubtItem[];
} {
  const allMarkers: VaultDoubtItem[] = [];

  for (const source of sources) {
    if (!source.notePath.toLowerCase().endsWith(".md")) {
      continue;
    }

    const linkedSession = sessionsByPath.get(source.notePath);
    const courseId =
      source.courseId ??
      linkedSession?.courseId ??
      resolveCourseIdFromPath(source.notePath, knownCourseIds);

    if (courseId === undefined) {
      continue;
    }

    const noteTitle =
      source.title ?? linkedSession?.title ?? getBasenameWithoutMd(source.notePath);
    const sessionDate = source.sessionDate ?? linkedSession?.date;
    const sessionTime = source.sessionTime ?? linkedSession?.time;
    const topic = source.topic ?? linkedSession?.topic;

    const { bodyLines, lineOffset } = stripFrontmatter(source.rawContent);

    for (let idx = 0; idx < bodyLines.length; idx += 1) {
      const line = bodyLines[idx];
      if (line === undefined) {
        continue;
      }

      const checkboxMatch = CHECKBOX_TASK_REGEX.exec(line);
      if (checkboxMatch === null) {
        continue;
      }

      const checkChar = checkboxMatch[1] ?? " ";
      const rawTaskText = checkboxMatch[2] ?? "";
      const classified = classifyTaskMarker(rawTaskText);
      if (classified === null) {
        continue;
      }

      const status: DoubtStatus = checkChar.toLowerCase() === "x" ? "resolved" : "open";
      const lineNumber = lineOffset + idx + 1;

      allMarkers.push({
        id: `${source.notePath}#L${lineNumber}`,
        kind: classified.kind,
        text: classified.cleanText,
        status,
        courseId,
        sourceNotePath: source.notePath,
        sourceNoteTitle: noteTitle,
        lineNumber,
        ...(sessionDate !== undefined ? { sessionDate } : {}),
        ...(sessionTime !== undefined ? { sessionTime } : {}),
        ...(topic !== undefined ? { topic } : {}),
      });
    }
  }

  allMarkers.sort((a, b) => {
    if (a.status !== b.status) {
      return a.status === "open" ? -1 : 1;
    }
    const dateDiff = (b.sessionDate ?? "").localeCompare(a.sessionDate ?? "");
    if (dateDiff !== 0) {
      return dateDiff;
    }
    const pathDiff = a.sourceNotePath.localeCompare(b.sourceNotePath);
    if (pathDiff !== 0) {
      return pathDiff;
    }
    return a.lineNumber - b.lineNumber;
  });

  return {
    doubts: allMarkers.filter((item) => item.kind === "doubt"),
    allMarkers,
  };
}
