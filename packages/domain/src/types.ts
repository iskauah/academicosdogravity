import type {
  Assessment,
  CourseId,
  IsoDate,
  MessageId,
  NextAction,
  OperationId,
  Timestamp,
  VaultMetadata,
  VaultSnapshot,
} from "@academic-os/contracts";

export interface RawVaultFile {
  readonly path: string;
  readonly rawContent?: string;
  readonly frontmatter?: Readonly<Record<string, unknown>>;
  readonly contentHash?: string;
}

export type DomainDiagnosticCategory =
  | "structural_error"
  | "invalid_data"
  | "incomplete_data"
  | "consistency_warning"
  | "ignored_note";

export type DomainDiagnosticCode =
  | "INVALID_PATH"
  | "DUPLICATE_NOTE_PATH"
  | "MALFORMED_FRONTMATTER"
  | "NON_MARKDOWN_FILE"
  | "EXCLUDED_TEMPLATE"
  | "EXCLUDED_INDEX_NOTE"
  | "EXCLUDED_SYSTEM_PATH"
  | "EXCLUDED_ATTACHMENT"
  | "IGNORED_NON_ACADEMIC_NOTE"
  | "UNKNOWN_COURSE_FOLDER"
  | "MISSING_COURSE_REFERENCE"
  | "COURSE_FOLDER_MISMATCH"
  | "INVALID_DATE"
  | "INVALID_TIME"
  | "INVALID_WEIGHT"
  | "INVALID_GRADE"
  | "INVALID_CONTENT_HASH"
  | "AMBIGUOUS_YAML_VALUE"
  | "INCOMPLETE_ASSESSMENT"
  | "INCOMPLETE_STUDY_SESSION"
  | "AMBIGUOUS_SESSION_TYPE"
  | "UNRESOLVED_ASSESSMENT_LINK"
  | "COURSE_WEIGHT_SUM_UNDER_100"
  | "COURSE_WEIGHT_SUM_OVER_100"
  | "AMBIGUOUS_NEXT_ACTION_ORDER";

export interface DomainDiagnostic {
  readonly category: DomainDiagnosticCategory;
  readonly code: DomainDiagnosticCode;
  readonly message: string;
  readonly path?: string;
  readonly courseId?: string;
  readonly field?: string;
}

export type AssessmentStatus =
  | "graded"
  | "scheduled"
  | "pending_grade"
  | "undetermined";

export interface MappedAssessment {
  readonly assessment: Assessment;
  readonly status: AssessmentStatus;
}

export type CourseWeightStatus =
  | "none"
  | "incomplete"
  | "complete"
  | "exceeds_100";

export interface CourseWeightSummary {
  readonly courseId: CourseId;
  readonly assessmentCount: number;
  readonly totalWeightPercent: number;
  readonly status: CourseWeightStatus;
}

export interface SnapshotBuildContext {
  readonly vault: Omit<VaultMetadata, "noteCount">;
  readonly messageId: MessageId;
  readonly snapshotId: MessageId;
  readonly timestamp: Timestamp;
  readonly sequence: number;
  readonly operationId?: OperationId;
  readonly referenceDate?: IsoDate;
  readonly knownCourses?: readonly string[];
}

export interface SnapshotBuildResult {
  readonly snapshot: VaultSnapshot;
  readonly assessments: readonly MappedAssessment[];
  readonly courseWeightSummaries: readonly CourseWeightSummary[];
  readonly allNextActions: readonly NextAction[];
  readonly diagnostics: readonly DomainDiagnostic[];
}
