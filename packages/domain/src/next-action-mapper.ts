import type {
  CourseId,
  NextAction,
  StudySession,
} from "@academic-os/contracts";
import { compareStringsDeterministic } from "./path-normalizer.js";
import type { DomainDiagnostic } from "./types.js";

export interface NextActionMappingResult {
  readonly latestByCourse: readonly NextAction[];
  readonly allActions: readonly NextAction[];
  readonly diagnostics: readonly DomainDiagnostic[];
}

function compareSessionOrder(a: NextAction, b: NextAction): number {
  const byDate = compareStringsDeterministic(a.sessionDate, b.sessionDate);
  if (byDate !== 0) return byDate;

  const byTime = compareStringsDeterministic(
    a.sessionTime ?? "",
    b.sessionTime ?? "",
  );
  if (byTime !== 0) return byTime;

  return compareStringsDeterministic(a.sourceNotePath, b.sourceNotePath);
}

export function mapNextActions(
  sessions: readonly StudySession[],
): NextActionMappingResult {
  const allActions: NextAction[] = [];

  for (const session of sessions) {
    if (session.nextAction === undefined) {
      continue;
    }

    allActions.push({
      courseId: session.courseId,
      description: session.nextAction,
      sourceNotePath: session.notePath,
      sessionDate: session.date,
      ...(session.time !== undefined ? { sessionTime: session.time } : {}),
    });
  }

  allActions.sort((a, b) => {
    const byCourse = compareStringsDeterministic(a.courseId, b.courseId);
    if (byCourse !== 0) return byCourse;
    return compareSessionOrder(a, b);
  });

  const byCourse = new Map<CourseId, NextAction[]>();
  for (const action of allActions) {
    const group = byCourse.get(action.courseId);
    if (group !== undefined) {
      group.push(action);
    } else {
      byCourse.set(action.courseId, [action]);
    }
  }

  const latestByCourse: NextAction[] = [];
  const diagnostics: DomainDiagnostic[] = [];

  const sortedCourses = [...byCourse.keys()].sort(compareStringsDeterministic);
  for (const courseId of sortedCourses) {
    const group = byCourse.get(courseId) ?? [];
    const latest = group[group.length - 1];
    if (latest === undefined) {
      continue;
    }

    const tiedActions = group.filter(
      (candidate) =>
        candidate.sessionDate === latest.sessionDate &&
        (candidate.sessionTime ?? "") === (latest.sessionTime ?? "") &&
        candidate.description !== latest.description,
    );

    if (tiedActions.length > 0) {
      diagnostics.push({
        category: "consistency_warning",
        code: "AMBIGUOUS_NEXT_ACTION_ORDER",
        message: `Course "${courseId}" has multiple sessions on ${latest.sessionDate}${latest.sessionTime !== undefined ? ` ${latest.sessionTime}` : ""} with different "proxima_acao" values; deterministic path tie-breaker selected "${latest.sourceNotePath}"`,
        path: latest.sourceNotePath,
        courseId,
        field: "proxima_acao",
      });
    }

    latestByCourse.push(latest);
  }

  return {
    latestByCourse,
    allActions,
    diagnostics,
  };
}
