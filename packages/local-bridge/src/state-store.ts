import {
  VaultSnapshotSchema,
  type Assessment,
  type Course,
  type CourseId,
  type IsoDate,
  type MessageId,
  type NoteDeleted,
  type NoteRenamed,
  type NoteUpserted,
  type StudySession,
  type VaultId,
  type VaultPath,
  type VaultSnapshot,
} from "@academic-os/contracts";
import {
  analyzeCourseWeights,
  compareStringsDeterministic,
  createCourseCatalog,
  determineAssessmentStatus,
  getBasenameWithoutMd,
  getPathSegments,
  isAssessmentCandidate,
  isStudySessionCandidate,
  mapAssessmentNote,
  mapNextActions,
  mapStudySessionNote,
  scanVaultFiles,
  type CourseWeightSummary,
  type DomainDiagnostic,
  type MappedAssessment,
} from "@academic-os/domain";
import { createProtocolError } from "./errors.js";
import type {
  BridgeDiagnosticRecord,
  EventApplyOutcome,
  SnapshotApplyOutcome,
  VaultDiagnosticsPayload,
} from "./types.js";

const MAX_RETAINED_BRIDGE_DIAGNOSTICS = 200;

interface VaultProjectionEntry {
  snapshot: VaultSnapshot;
  snapshotPayloadDigest: string;
  activeSessionId: string;
  revokedSessionIds: Set<string>;
  lastSnapshotId: MessageId;
  lastSequence: number;
  reconciliationRequired: boolean;
  seenMessageIds: Set<MessageId>;
  seenSnapshotDigests: Map<MessageId, string>;
  courseWeightSummaries: readonly CourseWeightSummary[];
  domainDiagnostics: readonly DomainDiagnostic[];
  bridgeDiagnostics: BridgeDiagnosticRecord[];
  counters: {
    snapshotsAccepted: number;
    eventsAccepted: number;
    duplicatesIgnored: number;
    messagesRejected: number;
  };
}

function stableSnapshotPayloadKey(snapshot: VaultSnapshot): string {
  return JSON.stringify({
    vault: snapshot.vault,
    courses: snapshot.courses,
    assessments: snapshot.assessments,
    studySessions: snapshot.studySessions,
    nextActions: snapshot.nextActions,
  });
}

function sortAssessments(assessments: Assessment[]): Assessment[] {
  return [...assessments].sort((a, b) => {
    const byDate = compareStringsDeterministic(a.dueDate, b.dueDate);
    if (byDate !== 0) return byDate;
    const byCourse = compareStringsDeterministic(a.courseId, b.courseId);
    if (byCourse !== 0) return byCourse;
    return compareStringsDeterministic(a.notePath, b.notePath);
  });
}

function sortStudySessions(sessions: StudySession[]): StudySession[] {
  return [...sessions].sort((a, b) => {
    const byDate = compareStringsDeterministic(a.date, b.date);
    if (byDate !== 0) return byDate;
    const byTime = compareStringsDeterministic(a.time ?? "", b.time ?? "");
    if (byTime !== 0) return byTime;
    const byCourse = compareStringsDeterministic(a.courseId, b.courseId);
    if (byCourse !== 0) return byCourse;
    return compareStringsDeterministic(a.notePath, b.notePath);
  });
}

function toMappedAssessments(
  assessments: readonly Assessment[],
  referenceDate?: IsoDate,
): MappedAssessment[] {
  return assessments.map((assessment) => ({
    assessment,
    status: determineAssessmentStatus(
      assessment.dueDate,
      assessment.grade ?? null,
      referenceDate,
    ),
  }));
}

function pushBridgeDiagnostic(
  list: BridgeDiagnosticRecord[],
  record: BridgeDiagnosticRecord,
): void {
  list.push(record);
  if (list.length > MAX_RETAINED_BRIDGE_DIAGNOSTICS) {
    list.splice(0, list.length - MAX_RETAINED_BRIDGE_DIAGNOSTICS);
  }
}

export class VaultStateStore {
  readonly #vaults = new Map<VaultId, VaultProjectionEntry>();
  readonly #globalDiagnostics: BridgeDiagnosticRecord[] = [];
  readonly #referenceDate: IsoDate | undefined;
  readonly #now: () => number;
  #activeVaultId: VaultId | null = null;
  #globalRejections = 0;

  constructor(options?: {
    readonly referenceDate?: IsoDate;
    readonly now?: () => number;
  }) {
    this.#referenceDate = options?.referenceDate;
    this.#now = options?.now ?? (() => Date.now());
  }

  getActiveVaultId(): VaultId | null {
    return this.#activeVaultId;
  }

  getKnownVaultIds(): readonly VaultId[] {
    return [...this.#vaults.keys()].sort(compareStringsDeterministic);
  }

  hasAnyDegradedVault(): boolean {
    for (const entry of this.#vaults.values()) {
      if (entry.reconciliationRequired) {
        return true;
      }
    }
    return false;
  }

  isVaultDegraded(vaultId: VaultId): boolean {
    return this.#vaults.get(vaultId)?.reconciliationRequired ?? false;
  }

  getActiveProducerSessionId(vaultId: VaultId): string | undefined {
    const entry = this.#vaults.get(vaultId);
    if (entry === undefined) {
      return undefined;
    }
    if (entry.revokedSessionIds.has(entry.activeSessionId)) {
      return undefined;
    }
    return entry.activeSessionId;
  }

  isSessionRevokedForVault(vaultId: VaultId, sessionId: string): boolean {
    return this.#vaults.get(vaultId)?.revokedSessionIds.has(sessionId) ?? false;
  }

  getSnapshot(vaultId?: VaultId): VaultSnapshot | undefined {
    const targetId = vaultId ?? this.#activeVaultId;
    if (targetId === null) {
      return undefined;
    }
    return this.#vaults.get(targetId)?.snapshot;
  }

  getSyncMeta(vaultId?: VaultId): {
    readonly activeVaultId: VaultId | null;
    readonly lastSnapshotId: MessageId | null;
    readonly lastSequence: number | null;
    readonly reconciliationRequired: boolean;
  } {
    const targetId = vaultId ?? this.#activeVaultId;
    if (targetId === null) {
      return {
        activeVaultId: null,
        lastSnapshotId: null,
        lastSequence: null,
        reconciliationRequired: false,
      };
    }

    const entry = this.#vaults.get(targetId);
    if (entry === undefined) {
      return {
        activeVaultId: null,
        lastSnapshotId: null,
        lastSequence: null,
        reconciliationRequired: false,
      };
    }

    return {
      activeVaultId: targetId,
      lastSnapshotId: entry.lastSnapshotId,
      lastSequence: entry.lastSequence,
      reconciliationRequired: entry.reconciliationRequired,
    };
  }

  getActiveSyncMeta(): {
    readonly activeVaultId: VaultId | null;
    readonly lastSnapshotId: MessageId | null;
    readonly lastSequence: number | null;
    readonly reconciliationRequired: boolean;
  } {
    return this.getSyncMeta();
  }

  markSessionDisconnected(sessionId: string): readonly VaultId[] {
    const timestamp = new Date(this.#now()).toISOString();
    const affectedVaultIds: VaultId[] = [];
    for (const [vaultId, entry] of this.#vaults.entries()) {
      if (entry.activeSessionId === sessionId) {
        entry.revokedSessionIds.add(sessionId);
        entry.reconciliationRequired = true;
        affectedVaultIds.push(vaultId);
        pushBridgeDiagnostic(entry.bridgeDiagnostics, {
          timestamp,
          severity: "warning",
          code: "PRODUCER_DISCONNECTED",
          message:
            "Producer session disconnected and revoked; a new session with a fresh snapshot is required to reconcile state",
          vaultId,
        });
      }
    }
    return affectedVaultIds;
  }

  recordRejection(code: string, message: string, vaultId?: VaultId): void {
    const record: BridgeDiagnosticRecord = {
      timestamp: new Date(this.#now()).toISOString(),
      severity: "error",
      code,
      message,
      ...(vaultId !== undefined ? { vaultId } : {}),
    };

    if (vaultId !== undefined) {
      const entry = this.#vaults.get(vaultId);
      if (entry !== undefined) {
        entry.counters.messagesRejected += 1;
        pushBridgeDiagnostic(entry.bridgeDiagnostics, record);
        return;
      }
    }

    this.#globalRejections += 1;
    pushBridgeDiagnostic(this.#globalDiagnostics, record);
  }

  applySnapshot(
    rawSnapshot: unknown,
    sessionId: string,
  ): SnapshotApplyOutcome {
    const parsed = VaultSnapshotSchema.safeParse(rawSnapshot);
    if (!parsed.success) {
      const error = createProtocolError(
        "INVALID_MESSAGE",
        "Snapshot payload failed protocol v1.0.0 schema validation",
        {
          details: {
            issueCount: parsed.error.issues.length,
            firstPath: parsed.error.issues[0]?.path.join(".") || "root",
          },
        },
      );
      this.recordRejection(error.code, error.message);
      return { accepted: false, duplicate: false, reconciled: false, error };
    }

    const snapshot = parsed.data;
    const vaultId = snapshot.vault.vaultId;
    const payloadDigest = stableSnapshotPayloadKey(snapshot);
    const existing = this.#vaults.get(vaultId);
    const nowIso = new Date(this.#now()).toISOString();

    if (existing !== undefined) {
      // 0. Server-side revocation check runs FIRST: a revoked session can NEVER mutate or reclaim a vault.
      if (existing.revokedSessionIds.has(sessionId)) {
        const error = createProtocolError(
          "UNAUTHORIZED",
          `Producer session has been revoked for vault "${vaultId}" and cannot submit snapshots`,
          {
            requestId: snapshot.messageId,
            details: { vaultId },
          },
        );
        this.recordRejection(error.code, error.message, vaultId);
        return { accepted: false, duplicate: false, reconciled: false, error };
      }

      // 1. Check exact idempotent duplicate by snapshotId or messageId
      const seenDigest = existing.seenSnapshotDigests.get(snapshot.snapshotId);
      if (seenDigest !== undefined) {
        if (
          seenDigest === payloadDigest &&
          snapshot.sequence === existing.lastSequence
        ) {
          existing.counters.duplicatesIgnored += 1;
          pushBridgeDiagnostic(existing.bridgeDiagnostics, {
            timestamp: nowIso,
            severity: "info",
            code: "DUPLICATE_SNAPSHOT_IGNORED",
            message: `Idempotent duplicate snapshot "${snapshot.snapshotId}" (sequence ${snapshot.sequence}) ignored`,
            vaultId,
            messageId: snapshot.messageId,
            sequence: snapshot.sequence,
          });
          return {
            accepted: true,
            duplicate: true,
            reconciled: false,
            snapshot: existing.snapshot,
          };
        }

        const error = createProtocolError(
          "CONFLICT_VERSION_MISMATCH",
          `Snapshot "${snapshot.snapshotId}" was already processed with different payload or sequence`,
          {
            requestId: snapshot.messageId,
            details: {
              vaultId,
              receivedSequence: snapshot.sequence,
              lastSequence: existing.lastSequence,
            },
          },
        );
        this.recordRejection(error.code, error.message, vaultId);
        return { accepted: false, duplicate: false, reconciled: false, error };
      }

      if (existing.seenMessageIds.has(snapshot.messageId)) {
        const error = createProtocolError(
          "CONFLICT_VERSION_MISMATCH",
          `Duplicate messageId "${snapshot.messageId}" reused for a different snapshot`,
          { requestId: snapshot.messageId },
        );
        this.recordRejection(error.code, error.message, vaultId);
        return { accepted: false, duplicate: false, reconciled: false, error };
      }

      // 2. Determine whether this snapshot starts a new reconciliation epoch
      const isTakeover = existing.activeSessionId !== sessionId;
      const isReconciliationEpoch =
        existing.reconciliationRequired || isTakeover;

      if (!isReconciliationEpoch && snapshot.sequence <= existing.lastSequence) {
        const error = createProtocolError(
          "CONFLICT_VERSION_MISMATCH",
          `Out-of-order snapshot rejected: received sequence ${snapshot.sequence}, expected > ${existing.lastSequence}`,
          {
            requestId: snapshot.messageId,
            details: {
              vaultId,
              receivedSequence: snapshot.sequence,
              lastSequence: existing.lastSequence,
            },
          },
        );
        this.recordRejection(error.code, error.message, vaultId);
        return { accepted: false, duplicate: false, reconciled: false, error };
      }

      // 3. Atomic projection replacement (compute derived diagnostics first)
      const weightAnalysis = analyzeCourseWeights(
        snapshot.courses,
        toMappedAssessments(snapshot.assessments, this.#referenceDate),
      );

      let revokedSessionId: string | undefined;
      if (isTakeover) {
        revokedSessionId = existing.activeSessionId;
        existing.revokedSessionIds.add(revokedSessionId);
        pushBridgeDiagnostic(existing.bridgeDiagnostics, {
          timestamp: nowIso,
          severity: "warning",
          code: "PRODUCER_SESSION_REVOKED",
          message: `Previous producer session for vault "${vaultId}" was permanently revoked upon takeover by a newer plugin session`,
          vaultId,
          messageId: snapshot.messageId,
          sequence: snapshot.sequence,
        });
      }

      existing.snapshot = snapshot;
      existing.snapshotPayloadDigest = payloadDigest;
      existing.activeSessionId = sessionId;
      existing.lastSnapshotId = snapshot.snapshotId;
      existing.lastSequence = snapshot.sequence;
      existing.reconciliationRequired = false;
      existing.seenMessageIds.add(snapshot.messageId);
      existing.seenSnapshotDigests.set(snapshot.snapshotId, payloadDigest);
      existing.courseWeightSummaries = weightAnalysis.summaries;
      existing.domainDiagnostics = weightAnalysis.diagnostics;
      existing.counters.snapshotsAccepted += 1;

      if (isReconciliationEpoch) {
        pushBridgeDiagnostic(existing.bridgeDiagnostics, {
          timestamp: nowIso,
          severity: "info",
          code: "SNAPSHOT_RECONCILED",
          message: `Vault "${vaultId}" reconciled with snapshot "${snapshot.snapshotId}" at sequence ${snapshot.sequence}`,
          vaultId,
          messageId: snapshot.messageId,
          sequence: snapshot.sequence,
        });
      }

      this.#activeVaultId = vaultId;
      return {
        accepted: true,
        duplicate: false,
        reconciled: isReconciliationEpoch,
        ...(revokedSessionId !== undefined ? { revokedSessionId } : {}),
        snapshot,
      };
    }

    // First snapshot ever for this vaultId
    const weightAnalysis = analyzeCourseWeights(
      snapshot.courses,
      toMappedAssessments(snapshot.assessments, this.#referenceDate),
    );

    const newEntry: VaultProjectionEntry = {
      snapshot,
      snapshotPayloadDigest: payloadDigest,
      activeSessionId: sessionId,
      revokedSessionIds: new Set<string>(),
      lastSnapshotId: snapshot.snapshotId,
      lastSequence: snapshot.sequence,
      reconciliationRequired: false,
      seenMessageIds: new Set([snapshot.messageId]),
      seenSnapshotDigests: new Map([[snapshot.snapshotId, payloadDigest]]),
      courseWeightSummaries: weightAnalysis.summaries,
      domainDiagnostics: weightAnalysis.diagnostics,
      bridgeDiagnostics: [],
      counters: {
        snapshotsAccepted: 1,
        eventsAccepted: 0,
        duplicatesIgnored: 0,
        messagesRejected: 0,
      },
    };

    this.#vaults.set(vaultId, newEntry);
    this.#activeVaultId = vaultId;

    return {
      accepted: true,
      duplicate: false,
      reconciled: false,
      snapshot,
    };
  }

  applyIncrementalEvent(
    event: NoteUpserted | NoteDeleted | NoteRenamed,
    sessionId: string,
  ): EventApplyOutcome {
    const vaultId = event.vaultId;
    const entry = this.#vaults.get(vaultId);
    const nowIso = new Date(this.#now()).toISOString();

    if (entry === undefined) {
      const error = createProtocolError(
        "VAULT_NOT_CONNECTED",
        `Cannot apply event "${event.type}" before an initial snapshot is registered for vault "${vaultId}"`,
        {
          requestId: event.messageId,
          details: { vaultId },
        },
      );
      this.recordRejection(error.code, error.message, vaultId);
      return {
        accepted: false,
        duplicate: false,
        reconciliationRequired: true,
        error,
      };
    }

    // 0. Server-side revocation check runs FIRST: revoked sessions can never submit events (not even replays).
    if (entry.revokedSessionIds.has(sessionId)) {
      const error = createProtocolError(
        "UNAUTHORIZED",
        `Producer session has been revoked for vault "${vaultId}" and cannot submit incremental events`,
        {
          requestId: event.messageId,
          details: { vaultId },
        },
      );
      this.recordRejection(error.code, error.message, vaultId);
      return {
        accepted: false,
        duplicate: false,
        reconciliationRequired: entry.reconciliationRequired,
        error,
      };
    }

    // 1. Idempotent duplicate detection by messageId
    if (entry.seenMessageIds.has(event.messageId)) {
      entry.counters.duplicatesIgnored += 1;
      pushBridgeDiagnostic(entry.bridgeDiagnostics, {
        timestamp: nowIso,
        severity: "info",
        code: "DUPLICATE_EVENT_IGNORED",
        message: `Duplicate event "${event.type}" (messageId "${event.messageId}", sequence ${event.sequence}) ignored`,
        vaultId,
        messageId: event.messageId,
        sequence: event.sequence,
      });
      return {
        accepted: true,
        duplicate: true,
        reconciliationRequired: entry.reconciliationRequired,
      };
    }

    // 2. Enforce single active producer ownership & require reconciliation if degraded
    if (entry.activeSessionId !== sessionId) {
      const error = createProtocolError(
        "UNAUTHORIZED",
        `Session is not the active producer for vault "${vaultId}"; submit a snapshot to assume ownership`,
        {
          requestId: event.messageId,
          details: {
            vaultId,
            receivedSequence: event.sequence,
            lastSequence: entry.lastSequence,
          },
        },
      );
      this.recordRejection(error.code, error.message, vaultId);
      return {
        accepted: false,
        duplicate: false,
        reconciliationRequired: entry.reconciliationRequired,
        error,
      };
    }

    if (entry.reconciliationRequired) {
      const error = createProtocolError(
        "CONFLICT_VERSION_MISMATCH",
        `Vault "${vaultId}" requires full snapshot reconciliation before applying incremental events`,
        {
          requestId: event.messageId,
          details: {
            vaultId,
            receivedSequence: event.sequence,
            lastSequence: entry.lastSequence,
          },
        },
      );
      this.recordRejection(error.code, error.message, vaultId);
      return {
        accepted: false,
        duplicate: false,
        reconciliationRequired: true,
        error,
      };
    }

    // 3. Enforce strict contiguous monotonic sequence (lastSequence + 1)
    const expectedSequence = entry.lastSequence + 1;
    if (event.sequence < expectedSequence) {
      const error = createProtocolError(
        "CONFLICT_VERSION_MISMATCH",
        `Stale or out-of-order event "${event.type}": received sequence ${event.sequence}, expected ${expectedSequence}`,
        {
          requestId: event.messageId,
          details: {
            vaultId,
            receivedSequence: event.sequence,
            expectedSequence,
          },
        },
      );
      this.recordRejection(error.code, error.message, vaultId);
      return {
        accepted: false,
        duplicate: false,
        reconciliationRequired: entry.reconciliationRequired,
        error,
      };
    }

    if (event.sequence > expectedSequence) {
      entry.reconciliationRequired = true;
      const error = createProtocolError(
        "CONFLICT_VERSION_MISMATCH",
        `Sequence gap detected for "${event.type}": received ${event.sequence}, expected ${expectedSequence}; snapshot reconciliation required`,
        {
          requestId: event.messageId,
          details: {
            vaultId,
            receivedSequence: event.sequence,
            expectedSequence,
          },
        },
      );
      this.recordRejection(error.code, error.message, vaultId);
      return {
        accepted: false,
        duplicate: false,
        reconciliationRequired: true,
        error,
      };
    }

    // 4. Compute candidate next projection atomically before committing
    const current = entry.snapshot;
    const knownCourseIds = current.courses.map((c) => c.id);
    const catalog = createCourseCatalog(
      knownCourseIds.length > 0 ? knownCourseIds : undefined,
    );
    const courseMap = new Map<CourseId, Course>(
      current.courses.map((course) => [course.id, course]),
    );

    let nextAssessments = [...current.assessments];
    let nextSessions = [...current.studySessions];
    const incrementalDiagnostics: DomainDiagnostic[] = [];
    let requiresReconciliationAfterApply = false;

    if (event.type === "note.upserted") {
      nextAssessments = nextAssessments.filter(
        (a) => a.notePath !== event.notePath,
      );
      nextSessions = nextSessions.filter((s) => s.notePath !== event.notePath);

      const scan = scanVaultFiles(
        [
          {
            path: event.notePath,
            frontmatter: event.frontmatter,
            contentHash: event.contentHash,
          },
        ],
        catalog,
      );
      incrementalDiagnostics.push(...scan.diagnostics);

      const scanned = scan.notes[0];
      if (scanned !== undefined) {
        const isAssessment = isAssessmentCandidate(scanned, event.frontmatter);
        const isSession =
          !isAssessment && isStudySessionCandidate(scanned, event.frontmatter);

        if (isAssessment) {
          const outcome = mapAssessmentNote(
            scanned,
            event.frontmatter,
            catalog,
            courseMap,
            this.#referenceDate,
          );
          incrementalDiagnostics.push(...outcome.diagnostics);
          if (outcome.mapped !== undefined) {
            nextAssessments.push(outcome.mapped.assessment);
          }
        } else if (isSession) {
          const outcome = mapStudySessionNote(
            scanned,
            event.frontmatter,
            catalog,
            courseMap,
          );
          incrementalDiagnostics.push(...outcome.diagnostics);
          if (outcome.session !== undefined) {
            nextSessions.push(outcome.session);
          }
        }
      }
    } else if (event.type === "note.deleted") {
      nextAssessments = nextAssessments.filter(
        (a) => a.notePath !== event.notePath,
      );
      nextSessions = nextSessions.filter((s) => s.notePath !== event.notePath);
    } else if (event.type === "note.renamed") {
      const oldFolder = getPathSegments(event.oldPath).slice(0, -1).join("/");
      const newFolder = getPathSegments(event.newPath).slice(0, -1).join("/");
      const isCrossFolderMove = oldFolder !== newFolder;

      if (isCrossFolderMove) {
        // NoteRenamed does not carry frontmatter; cross-folder moves can change course/location/exclusion rules.
        requiresReconciliationAfterApply = true;
        pushBridgeDiagnostic(entry.bridgeDiagnostics, {
          timestamp: nowIso,
          severity: "warning",
          code: "CROSS_FOLDER_RENAME_REQUIRES_SNAPSHOT",
          message: `NoteRenamed from "${event.oldPath}" to "${event.newPath}" crossed folder boundaries without frontmatter; snapshot reconciliation required`,
          vaultId,
          messageId: event.messageId,
          sequence: event.sequence,
        });
      } else {
        const newTitle = getBasenameWithoutMd(event.newPath);
        nextAssessments = nextAssessments.map((assessment) =>
          assessment.notePath === event.oldPath
            ? {
                ...assessment,
                notePath: event.newPath,
                title: newTitle,
                ...(event.contentHash !== undefined
                  ? { contentHash: event.contentHash }
                  : {}),
              }
            : assessment,
        );

        nextSessions = nextSessions.map((session) => {
          const updatedAssessmentPath: VaultPath | undefined =
            session.assessmentPath === event.oldPath
              ? event.newPath
              : session.assessmentPath;

          if (session.notePath === event.oldPath) {
            return {
              ...session,
              notePath: event.newPath,
              title: newTitle,
              ...(updatedAssessmentPath !== undefined
                ? { assessmentPath: updatedAssessmentPath }
                : {}),
              ...(event.contentHash !== undefined
                ? { contentHash: event.contentHash }
                : {}),
            };
          }

          if (updatedAssessmentPath !== session.assessmentPath) {
            return {
              ...session,
              ...(updatedAssessmentPath !== undefined
                ? { assessmentPath: updatedAssessmentPath }
                : {}),
            };
          }

          return session;
        });
      }
    }

    const sortedAssessments = sortAssessments(nextAssessments);
    const sortedSessions = sortStudySessions(nextSessions);
    const nextActionsResult = mapNextActions(sortedSessions);
    const weightAnalysis = analyzeCourseWeights(
      current.courses,
      toMappedAssessments(sortedAssessments, this.#referenceDate),
    );

    const candidateSnapshotRaw = {
      ...current,
      messageId: event.messageId,
      timestamp: event.timestamp,
      sequence: event.sequence,
      assessments: sortedAssessments,
      studySessions: sortedSessions,
      nextActions: [...nextActionsResult.latestByCourse],
    };

    const validated = VaultSnapshotSchema.safeParse(candidateSnapshotRaw);
    if (!validated.success) {
      const error = createProtocolError(
        "INTERNAL_ERROR",
        "Resulting projection after incremental event failed contract validation; previous state preserved",
        { requestId: event.messageId },
      );
      this.recordRejection(error.code, error.message, vaultId);
      return {
        accepted: false,
        duplicate: false,
        reconciliationRequired: true,
        error,
      };
    }

    // Commit atomically
    entry.snapshot = validated.data;
    entry.snapshotPayloadDigest = stableSnapshotPayloadKey(validated.data);
    entry.lastSequence = event.sequence;
    entry.reconciliationRequired = requiresReconciliationAfterApply;
    entry.seenMessageIds.add(event.messageId);
    entry.courseWeightSummaries = weightAnalysis.summaries;
    entry.domainDiagnostics = [
      ...incrementalDiagnostics,
      ...weightAnalysis.diagnostics,
      ...nextActionsResult.diagnostics,
    ];
    entry.counters.eventsAccepted += 1;

    return {
      accepted: true,
      duplicate: false,
      reconciliationRequired: entry.reconciliationRequired,
    };
  }

  getDiagnostics(vaultId?: VaultId): VaultDiagnosticsPayload {
    const knownVaultIds = this.getKnownVaultIds();
    const targetId = vaultId ?? this.#activeVaultId;

    if (targetId === null) {
      return {
        vaultId: null,
        knownVaultIds,
        lastSnapshotId: null,
        lastSequence: null,
        reconciliationRequired: false,
        courseWeightSummaries: [],
        domainDiagnostics: [],
        bridgeDiagnostics: [...this.#globalDiagnostics],
        counters: {
          snapshotsAccepted: 0,
          eventsAccepted: 0,
          duplicatesIgnored: 0,
          messagesRejected: this.#globalRejections,
        },
      };
    }

    const entry = this.#vaults.get(targetId);
    if (entry === undefined) {
      return {
        vaultId: targetId,
        knownVaultIds,
        lastSnapshotId: null,
        lastSequence: null,
        reconciliationRequired: false,
        courseWeightSummaries: [],
        domainDiagnostics: [],
        bridgeDiagnostics: [...this.#globalDiagnostics],
        counters: {
          snapshotsAccepted: 0,
          eventsAccepted: 0,
          duplicatesIgnored: 0,
          messagesRejected: this.#globalRejections,
        },
      };
    }

    return {
      vaultId: targetId,
      knownVaultIds,
      lastSnapshotId: entry.lastSnapshotId,
      lastSequence: entry.lastSequence,
      reconciliationRequired: entry.reconciliationRequired,
      courseWeightSummaries: entry.courseWeightSummaries,
      domainDiagnostics: entry.domainDiagnostics,
      bridgeDiagnostics: [
        ...this.#globalDiagnostics,
        ...entry.bridgeDiagnostics,
      ],
      counters: {
        snapshotsAccepted: entry.counters.snapshotsAccepted,
        eventsAccepted: entry.counters.eventsAccepted,
        duplicatesIgnored: entry.counters.duplicatesIgnored,
        messagesRejected:
          entry.counters.messagesRejected + this.#globalRejections,
      },
    };
  }
}
