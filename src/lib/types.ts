import type {
  Assessment,
  BridgeStatus,
  Course,
  CourseId,
  IsoDate,
  NextAction,
  StudySession,
  StudySessionLocation,
  StudySessionType,
  Time24h,
  VaultPath,
  VaultSnapshot,
} from "@academic-os/contracts";
import type {
  AssessmentStatus,
  CourseWeightSummary,
  DomainDiagnostic,
} from "@academic-os/domain";

export type AcademicSectionId =
  | "dashboard"
  | "courses"
  | "assessments"
  | "sessions"
  | "actions"
  | "doubts";

export type VaultSourceMode = "test-vault" | "external-bridge";

export type DoubtStatus = "open" | "resolved";

export type StudyMarkerKind = "doubt" | "flashcard" | "error";

export interface VaultDoubtItem {
  readonly id: string;
  readonly kind: StudyMarkerKind;
  readonly text: string;
  readonly status: DoubtStatus;
  readonly courseId: CourseId;
  readonly sourceNotePath: VaultPath;
  readonly sourceNoteTitle: string;
  readonly lineNumber: number;
  readonly sessionDate?: IsoDate;
  readonly sessionTime?: Time24h;
  readonly topic?: string;
}

export interface BridgeDiagnosticsSummary {
  readonly vaultId: string | null;
  readonly lastSnapshotId: string | null;
  readonly lastSequence: number | null;
  readonly reconciliationRequired: boolean;
  readonly courseWeightSummaries: readonly CourseWeightSummary[];
  readonly domainDiagnostics: readonly DomainDiagnostic[];
  readonly counters: {
    readonly snapshotsAccepted: number;
    readonly eventsAccepted: number;
    readonly duplicatesIgnored: number;
    readonly messagesRejected: number;
  };
}

export interface AcademicOverviewResponse {
  readonly mode: VaultSourceMode;
  readonly sourceLabel: string;
  readonly readOnly: true;
  readonly referenceDate: IsoDate;
  readonly fetchedAt: string;
  readonly bridgeStatus: BridgeStatus;
  readonly snapshot: VaultSnapshot;
  readonly diagnostics: BridgeDiagnosticsSummary;
  readonly allNextActions: readonly NextAction[];
  readonly doubts: readonly VaultDoubtItem[];
  readonly studyMarkers: readonly VaultDoubtItem[];
}

export interface EnrichedAssessment extends Assessment {
  readonly status: AssessmentStatus;
  readonly courseName: string;
  readonly daysUntilDue: number | null;
  readonly linkedSessionsCount: number;
}

export interface CourseAcademicSummary {
  readonly course: Course;
  readonly displayName: string;
  readonly assessments: readonly EnrichedAssessment[];
  readonly gradedCount: number;
  readonly upcomingCount: number;
  readonly totalWeightPercent: number;
  readonly gradedWeightPercent: number;
  readonly weightStatus: CourseWeightSummary["status"];
  readonly currentWeightedAverage: number | null;
  readonly securedPoints: number;
  readonly nextAssessment: EnrichedAssessment | null;
  readonly sessions: readonly StudySession[];
  readonly sessionsByType: Readonly<Record<StudySessionType, number>>;
  readonly sessionsByLocation: Readonly<Record<StudySessionLocation, number>>;
  readonly activeNextAction: NextAction | null;
  readonly allNextActions: readonly NextAction[];
  readonly openDoubtsCount: number;
  readonly totalDoubtsCount: number;
}
