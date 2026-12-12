import type {
  Assessment,
  CourseId,
  IsoDate,
  NextAction,
  StudySession,
  StudySessionLocation,
  StudySessionType,
  VaultSnapshot,
} from "@academic-os/contracts";
import type { AssessmentStatus, CourseWeightSummary } from "@academic-os/domain";
import type {
  CourseAcademicSummary,
  EnrichedAssessment,
  VaultDoubtItem,
} from "./types";

const SMALL_PORTUGUESE_WORDS = new Set([
  "a",
  "ao",
  "aos",
  "as",
  "com",
  "da",
  "das",
  "de",
  "do",
  "dos",
  "e",
  "em",
  "na",
  "nas",
  "no",
  "nos",
  "o",
  "os",
  "para",
  "por",
]);

const ROMAN_NUMERALS = new Set(["i", "ii", "iii", "iv", "v", "vi"]);

export function formatCourseDisplayName(rawName: string): string {
  const trimmed = rawName.normalize("NFC").trim();
  if (trimmed.length === 0) {
    return trimmed;
  }

  return trimmed
    .split(/\s+/)
    .map((word, index) => {
      const lower = word.toLowerCase();
      if (ROMAN_NUMERALS.has(lower)) {
        return lower.toUpperCase();
      }
      if (index > 0 && SMALL_PORTUGUESE_WORDS.has(lower)) {
        return lower;
      }
      return lower.charAt(0).toUpperCase() + lower.slice(1);
    })
    .join(" ");
}

export function formatSentenceTitle(rawTitle: string): string {
  const trimmed = rawTitle.normalize("NFC").trim();
  if (trimmed.length === 0) {
    return trimmed;
  }
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

export function computeDaysBetweenIsoDates(
  fromIso: IsoDate,
  toIso: IsoDate,
): number {
  const fromUtc = Date.parse(`${fromIso}T00:00:00Z`);
  const toUtc = Date.parse(`${toIso}T00:00:00Z`);
  if (Number.isNaN(fromUtc) || Number.isNaN(toUtc)) {
    return 0;
  }
  return Math.round((toUtc - fromUtc) / 86_400_000);
}

export function deriveAssessmentStatus(
  assessment: Assessment,
  referenceDate?: IsoDate,
): AssessmentStatus {
  if (assessment.grade !== null && assessment.grade !== undefined) {
    return "graded";
  }
  if (referenceDate === undefined) {
    return "undetermined";
  }
  return assessment.dueDate >= referenceDate ? "scheduled" : "pending_grade";
}

export function formatPortugueseDate(isoDate: IsoDate): string {
  const parts = isoDate.split("-");
  if (parts.length !== 3) {
    return isoDate;
  }
  const [year, month, day] = parts;
  return `${day}/${month}/${year}`;
}

export function formatGrade(grade: number | null | undefined): string {
  if (grade === null || grade === undefined) {
    return "—";
  }
  return grade.toFixed(1).replace(".", ",");
}

export function formatPercent(value: number): string {
  const rounded = Math.round(value * 10) / 10;
  return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(1).replace(".", ",")}%`;
}

export function formatRelativeDaysLabel(daysUntilDue: number | null): string {
  if (daysUntilDue === null) {
    return "";
  }
  if (daysUntilDue === 0) {
    return "Hoje";
  }
  if (daysUntilDue === 1) {
    return "Amanhã";
  }
  if (daysUntilDue > 1) {
    return `Em ${daysUntilDue} dias`;
  }
  const overdueDays = Math.abs(daysUntilDue);
  return overdueDays === 1 ? "Há 1 dia" : `Há ${overdueDays} dias`;
}

export function computeWeightedAverage(
  assessments: readonly Assessment[],
): {
  readonly weightedAverage: number | null;
  readonly gradedWeightPercent: number;
  readonly securedPoints: number;
} {
  let weightedSum = 0;
  let gradedWeight = 0;

  for (const assessment of assessments) {
    if (assessment.grade !== null && assessment.grade !== undefined) {
      weightedSum += assessment.grade * assessment.weightPercent;
      gradedWeight += assessment.weightPercent;
    }
  }

  if (gradedWeight <= 0) {
    return {
      weightedAverage: null,
      gradedWeightPercent: 0,
      securedPoints: 0,
    };
  }

  return {
    weightedAverage: Math.round((weightedSum / gradedWeight) * 100) / 100,
    gradedWeightPercent: Math.round(gradedWeight * 10) / 10,
    securedPoints: Math.round((weightedSum / 100) * 100) / 100,
  };
}

export function enrichAssessments(
  snapshot: VaultSnapshot,
  referenceDate: IsoDate,
): readonly EnrichedAssessment[] {
  const courseNameById = new Map<CourseId, string>(
    snapshot.courses.map((course) => [course.id, formatCourseDisplayName(course.name)]),
  );

  const sessionCountByAssessmentPath = new Map<string, number>();
  for (const session of snapshot.studySessions) {
    if (session.assessmentPath !== undefined) {
      sessionCountByAssessmentPath.set(
        session.assessmentPath,
        (sessionCountByAssessmentPath.get(session.assessmentPath) ?? 0) + 1,
      );
    }
  }

  return snapshot.assessments.map((assessment) => {
    const status = deriveAssessmentStatus(assessment, referenceDate);
    const daysUntilDue =
      status === "graded"
        ? null
        : computeDaysBetweenIsoDates(referenceDate, assessment.dueDate);

    return {
      ...assessment,
      status,
      courseName:
        courseNameById.get(assessment.courseId) ??
        formatCourseDisplayName(assessment.courseId),
      daysUntilDue,
      linkedSessionsCount:
        sessionCountByAssessmentPath.get(assessment.notePath) ?? 0,
    };
  });
}

export function buildCourseAcademicSummaries(params: {
  readonly snapshot: VaultSnapshot;
  readonly referenceDate: IsoDate;
  readonly weightSummaries: readonly CourseWeightSummary[];
  readonly allNextActions: readonly NextAction[];
  readonly doubts: readonly VaultDoubtItem[];
}): readonly CourseAcademicSummary[] {
  const { snapshot, referenceDate, weightSummaries, allNextActions, doubts } =
    params;

  const enrichedAssessments = enrichAssessments(snapshot, referenceDate);
  const weightByCourse = new Map<CourseId, CourseWeightSummary>(
    weightSummaries.map((w) => [w.courseId, w]),
  );
  const latestActionByCourse = new Map<CourseId, NextAction>(
    snapshot.nextActions.map((action) => [action.courseId, action]),
  );

  return snapshot.courses.map((course) => {
    const courseAssessments = enrichedAssessments.filter(
      (a) => a.courseId === course.id,
    );
    const courseSessions = snapshot.studySessions
      .filter((s) => s.courseId === course.id)
      .sort((a, b) => {
        const byDate = b.date.localeCompare(a.date);
        if (byDate !== 0) return byDate;
        return (b.time ?? "").localeCompare(a.time ?? "");
      });

    const sessionsByType: Record<StudySessionType, number> = {
      aprendizagem: 0,
      revisão: 0,
      prática: 0,
      "recuperação ativa": 0,
    };
    const sessionsByLocation: Record<StudySessionLocation, number> = {
      "em aula": 0,
      "estudo autónomo": 0,
    };

    for (const session of courseSessions) {
      sessionsByType[session.sessionType] += 1;
      sessionsByLocation[session.location] += 1;
    }

    const gradeStats = computeWeightedAverage(courseAssessments);
    const weightInfo = weightByCourse.get(course.id);
    const totalWeightPercent =
      weightInfo?.totalWeightPercent ??
      Math.round(
        courseAssessments.reduce((acc, item) => acc + item.weightPercent, 0) * 10,
      ) / 10;

    const weightStatus: CourseWeightSummary["status"] =
      weightInfo?.status ??
      (courseAssessments.length === 0
        ? "none"
        : Math.abs(totalWeightPercent - 100) < 1e-6
          ? "complete"
          : totalWeightPercent < 100
            ? "incomplete"
            : "exceeds_100");

    const upcomingAssessments = courseAssessments
      .filter((a) => a.status === "scheduled")
      .sort((a, b) => a.dueDate.localeCompare(b.dueDate));

    const courseDoubts = doubts.filter((d) => d.courseId === course.id);
    const courseAllActions = allNextActions
      .filter((a) => a.courseId === course.id)
      .sort((a, b) => {
        const byDate = b.sessionDate.localeCompare(a.sessionDate);
        if (byDate !== 0) return byDate;
        return (b.sessionTime ?? "").localeCompare(a.sessionTime ?? "");
      });

    return {
      course,
      displayName: formatCourseDisplayName(course.name),
      assessments: courseAssessments,
      gradedCount: courseAssessments.filter((a) => a.status === "graded").length,
      upcomingCount: upcomingAssessments.length,
      totalWeightPercent,
      gradedWeightPercent: gradeStats.gradedWeightPercent,
      weightStatus,
      currentWeightedAverage: gradeStats.weightedAverage,
      securedPoints: gradeStats.securedPoints,
      nextAssessment: upcomingAssessments[0] ?? null,
      sessions: courseSessions,
      sessionsByType,
      sessionsByLocation,
      activeNextAction: latestActionByCourse.get(course.id) ?? null,
      allNextActions: courseAllActions,
      openDoubtsCount: courseDoubts.filter((d) => d.status === "open").length,
      totalDoubtsCount: courseDoubts.length,
    };
  });
}

export function computeStudyDistribution(
  sessions: readonly StudySession[],
): {
  readonly byType: readonly {
    readonly type: StudySessionType;
    readonly label: string;
    readonly count: number;
    readonly percentage: number;
  }[];
  readonly byLocation: readonly {
    readonly location: StudySessionLocation;
    readonly label: string;
    readonly count: number;
    readonly percentage: number;
  }[];
} {
  const total = sessions.length;
  const typeOrder: readonly { type: StudySessionType; label: string }[] = [
    { type: "aprendizagem", label: "Aprendizagem" },
    { type: "prática", label: "Prática" },
    { type: "revisão", label: "Revisão" },
    { type: "recuperação ativa", label: "Recuperação ativa" },
  ];

  const locationOrder: readonly {
    location: StudySessionLocation;
    label: string;
  }[] = [
    { location: "estudo autónomo", label: "Estudo autónomo" },
    { location: "em aula", label: "Em aula" },
  ];

  const byType = typeOrder.map(({ type, label }) => {
    const count = sessions.filter((s) => s.sessionType === type).length;
    return {
      type,
      label,
      count,
      percentage: total > 0 ? Math.round((count / total) * 100) : 0,
    };
  });

  const byLocation = locationOrder.map(({ location, label }) => {
    const count = sessions.filter((s) => s.location === location).length;
    return {
      location,
      label,
      count,
      percentage: total > 0 ? Math.round((count / total) * 100) : 0,
    };
  });

  return { byType, byLocation };
}
