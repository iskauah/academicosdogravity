import type { IsoDate, VaultId, VaultPath } from "@academic-os/contracts";
import {
  getPathSegments,
  isMarkdownFilePath,
  normalizeVaultPath,
  type DomainDiagnostic,
} from "@academic-os/domain";
import {
  BridgeProducerClient,
  type BridgeClientMetrics,
} from "./bridge-client.js";
import {
  MetadataIndexingMonitor,
  type MetadataCacheReadinessPort,
  type MetadataIndexingState,
} from "./metadata-indexing-monitor.js";
import { PluginLogger, type PluginLogSink } from "./plugin-logger.js";
import {
  readProducerSessionCredential,
  resolveProducerSessionFilePath,
  type CredentialAclVerifier,
} from "./session-credential-reader.js";
import {
  ReadOnlyVaultReader,
  deriveVaultId,
  isExcludedVaultPath,
  type CachedNoteMetadata,
  type ReadOnlyObsidianVaultPort,
  type VaultFileEntry,
  type VaultSnapshotMetadataMetrics,
} from "./vault-reader.js";
import {
  evaluateVaultSafety,
  type VaultSafetyCheckResult,
} from "./vault-safety-guard.js";

const DEFAULT_MAX_BUFFERED_EVENTS = 500;
const MAX_CONSECUTIVE_BUFFER_RECONCILIATIONS = 3;

export interface SyncControllerOptions {
  readonly vaultPort: ReadOnlyObsidianVaultPort;
  readonly pluginVersion: string;
  readonly vaultIdOverride?: VaultId;
  readonly sessionFilePath?: string;
  readonly aclVerifier?: CredentialAclVerifier;
  readonly additionalBlockedVaultPaths?: readonly string[];
  readonly origin?: string | undefined;
  readonly referenceDate?: IsoDate;
  readonly ackTimeoutMs?: number;
  readonly handshakeTimeoutMs?: number;
  readonly reconnectBaseDelayMs?: number;
  readonly reconnectMaxDelayMs?: number;
  readonly metadataDebounceMs?: number;
  readonly metadataReadinessPort?: MetadataCacheReadinessPort;
  readonly metadataIndexingTimeoutMs?: number;
  readonly maxBufferedEvents?: number;
  readonly logSink?: PluginLogSink;
  readonly now?: () => number;
}

export interface SyncControllerRuntimeStatus {
  readonly safetyResult: VaultSafetyCheckResult;
  readonly vaultId: VaultId | null;
  readonly bridgeMetrics: BridgeClientMetrics | null;
  readonly metadataIndexingState: MetadataIndexingState;
  readonly lastSnapshotIndexingState: MetadataIndexingState | null;
  readonly snapshotFullyIndexed: boolean;
  readonly pendingBufferLength: number;
  readonly totalBufferedEventsCaptured: number;
  readonly bufferReconciliationsTriggered: number;
  readonly reconciliationEpoch: number;
  readonly staleBufferedEventsInvalidated: number;
  readonly metadataProgressReadErrorCount: number;
  readonly lastMetadataProgressError: string | null;
  readonly lastSnapshotDiagnosticsCount: number;
  readonly lastSnapshotDiagnostics: readonly DomainDiagnostic[];
  readonly lastSnapshotMetadataMetrics: VaultSnapshotMetadataMetrics;
  /** Backward-compatible alias for lastSnapshotMetadataMetrics.filesWithFrontmatterCount. */
  readonly lastSnapshotMetadataCacheHits: number;
  /** Backward-compatible alias for lastSnapshotMetadataMetrics.rawFallbackFilesCount. */
  readonly lastSnapshotRawFallbackHits: number;
}

type BufferedVaultChange =
  | {
      readonly captureOrder: number;
      readonly kind: "upsert";
      readonly path: VaultPath;
      readonly file: VaultFileEntry;
      readonly cachedContent?: string;
      readonly cacheOverride?: CachedNoteMetadata | null;
      readonly resolvers: Array<(ok: boolean) => void>;
    }
  | {
      readonly captureOrder: number;
      readonly kind: "rename";
      readonly oldPath: VaultPath;
      readonly newPath: VaultPath;
      readonly file: VaultFileEntry;
      readonly resolvers: Array<(ok: boolean) => void>;
    }
  | {
      readonly captureOrder: number;
      readonly kind: "delete";
      readonly path: VaultPath;
      readonly resolvers: Array<(ok: boolean) => void>;
    };

type BufferDrainPlan =
  | {
      readonly mode: "incremental";
      readonly events: readonly BufferedVaultChange[];
    }
  | {
      readonly mode: "reconcile";
      readonly reason: string;
    };

function resolveBufferedEntries(
  entries: readonly BufferedVaultChange[],
  outcome: boolean,
): void {
  for (const entry of entries) {
    for (const resolve of entry.resolvers) {
      resolve(outcome);
    }
  }
}

function getParentFolder(path: VaultPath): string {
  return getPathSegments(path).slice(0, -1).join("/");
}

/**
 * Coalesces repeated changes to the same path while preserving logical ordering,
 * and escalates to full snapshot reconciliation whenever sequence consistency
 * against the confirmed snapshot baseline cannot be guaranteed.
 */
function buildBufferDrainPlan(
  entries: readonly BufferedVaultChange[],
  snapshotCapturedPaths: ReadonlySet<VaultPath>,
  consistencyUncertain: boolean,
): BufferDrainPlan {
  if (consistencyUncertain) {
    return {
      mode: "reconcile",
      reason: "snapshot_read_drift_or_buffer_overflow",
    };
  }

  // First inspect renames against the snapshot baseline:
  // if a rename touches a path not in the confirmed snapshot, crosses folders,
  // or chains/conflicts with other operations on the same paths, reconcile via snapshot.
  const simulatedPaths = new Set<VaultPath>(snapshotCapturedPaths);
  const touchedByRename = new Set<VaultPath>();

  for (const entry of entries) {
    if (entry.kind === "rename") {
      const sameFolder =
        getParentFolder(entry.oldPath) === getParentFolder(entry.newPath);
      if (!sameFolder) {
        return {
          mode: "reconcile",
          reason: "buffered_cross_folder_rename",
        };
      }
      if (
        !simulatedPaths.has(entry.oldPath) ||
        simulatedPaths.has(entry.newPath) ||
        touchedByRename.has(entry.oldPath) ||
        touchedByRename.has(entry.newPath)
      ) {
        return {
          mode: "reconcile",
          reason: "ambiguous_buffered_rename_sequence",
        };
      }
      simulatedPaths.delete(entry.oldPath);
      simulatedPaths.add(entry.newPath);
      touchedByRename.add(entry.oldPath);
      touchedByRename.add(entry.newPath);
    } else if (entry.kind === "upsert") {
      if (touchedByRename.has(entry.path)) {
        return {
          mode: "reconcile",
          reason: "buffered_upsert_interleaved_with_rename",
        };
      }
      simulatedPaths.add(entry.path);
    } else if (entry.kind === "delete") {
      if (touchedByRename.has(entry.path)) {
        return {
          mode: "reconcile",
          reason: "buffered_delete_interleaved_with_rename",
        };
      }
      simulatedPaths.delete(entry.path);
    }
  }

  // Coalesce repeated edits to the same path without reordering unrelated paths
  const coalesced: BufferedVaultChange[] = [];
  for (const entry of entries) {
    if (entry.kind === "upsert") {
      // Remove any earlier upsert for the same path (superseded by this newer state)
      const prevIdx = coalesced.findIndex(
        (existing) => existing.kind === "upsert" && existing.path === entry.path,
      );
      if (prevIdx !== -1) {
        const previous = coalesced[prevIdx];
        if (previous !== undefined) {
          coalesced.splice(prevIdx, 1);
          coalesced.push({
            ...entry,
            resolvers: [...previous.resolvers, ...entry.resolvers],
          });
          continue;
        }
      }
      // If a delete for the same path came earlier, keep the delete folded only if path wasn't in snapshot;
      // otherwise replacing with latest upsert updates the projection cleanly.
      const prevDelIdx = coalesced.findIndex(
        (existing) => existing.kind === "delete" && existing.path === entry.path,
      );
      if (prevDelIdx !== -1) {
        const prevDel = coalesced[prevDelIdx];
        if (prevDel !== undefined) {
          coalesced.splice(prevDelIdx, 1);
          coalesced.push({
            ...entry,
            resolvers: [...prevDel.resolvers, ...entry.resolvers],
          });
          continue;
        }
      }
      coalesced.push(entry);
      continue;
    }

    if (entry.kind === "delete") {
      // Collapse any prior buffered upsert or duplicate delete for the same path into this delete
      const collectedResolvers: Array<(ok: boolean) => void> = [];
      for (let i = coalesced.length - 1; i >= 0; i -= 1) {
        const existing = coalesced[i];
        if (
          existing !== undefined &&
          ((existing.kind === "upsert" && existing.path === entry.path) ||
            (existing.kind === "delete" && existing.path === entry.path))
        ) {
          collectedResolvers.unshift(...existing.resolvers);
          coalesced.splice(i, 1);
        }
      }
      coalesced.push({
        ...entry,
        resolvers: [...collectedResolvers, ...entry.resolvers],
      });
      continue;
    }

    coalesced.push(entry);
  }

  return { mode: "incremental", events: coalesced };
}

export class AcademicOsSyncController {
  readonly #options: SyncControllerOptions;
  readonly #logger: PluginLogger;
  readonly #metadataDebounceMs: number;
  readonly #maxBufferedEvents: number;
  readonly #pendingMetadataTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();

  #safetyResult: VaultSafetyCheckResult;
  #prepared = false;
  #started = false;
  #stopped = false;
  #vaultId: VaultId | null = null;
  #vaultReader: ReadOnlyVaultReader | undefined;
  #bridgeClient: BridgeProducerClient | undefined;
  #metadataMonitor: MetadataIndexingMonitor | undefined;

  #metadataIndexingState: MetadataIndexingState;
  #lastSnapshotIndexingState: MetadataIndexingState | null = null;
  #pendingLateResolvedReconciliation = false;

  #hasCompletedInitialSync = false;
  #snapshotInProgress = false;
  #activeSnapshotStartOrder = 0;
  #activeSnapshotIndexingState: MetadataIndexingState = "pending";
  #lastSnapshotCapturedPaths: ReadonlySet<VaultPath> = new Set();
  #lastSnapshotDiagnostics: readonly DomainDiagnostic[] = [];

  readonly #pendingBuffer: BufferedVaultChange[] = [];
  #captureOrder = 0;
  #drainingBuffer = false;
  #activeDrainEpoch: number | null = null;
  #reconciliationEpoch = 0;
  #reconciliationPending = false;
  #bufferConsistencyUncertain = false;
  #totalBufferedEventsCaptured = 0;
  #bufferReconciliationsTriggered = 0;
  #staleBufferedEventsInvalidated = 0;
  #consecutiveBufferReconciliations = 0;

  constructor(options: SyncControllerOptions) {
    this.#options = options;
    this.#logger = new PluginLogger({
      ...(options.logSink !== undefined ? { sink: options.logSink } : {}),
      ...(options.now !== undefined ? { now: options.now } : {}),
    });
    this.#metadataDebounceMs = options.metadataDebounceMs ?? 80;
    this.#maxBufferedEvents =
      options.maxBufferedEvents ?? DEFAULT_MAX_BUFFERED_EVENTS;
    this.#metadataIndexingState =
      options.metadataReadinessPort !== undefined ? "pending" : "complete";
    this.#safetyResult = {
      allowed: false,
      code: "AMBIGUOUS_VAULT_IDENTITY",
      reason: "Controller not started yet",
    };
  }

  getLogger(): PluginLogger {
    return this.#logger;
  }

  getRuntimeStatus(): SyncControllerRuntimeStatus {
    const readerStats = this.#vaultReader?.getLastSnapshotStats() ?? {
      totalMarkdownFiles: 0,
      indexedFilesCount: 0,
      filesWithFrontmatterCount: 0,
      rawFallbackFilesCount: 0,
      metadataCacheHits: 0,
      rawFallbackHits: 0,
    };
    const bridgeMetrics = this.#bridgeClient?.getMetrics() ?? null;
    const monitorSnapshot = this.#metadataMonitor?.getSnapshot();
    const currentIndexingState =
      monitorSnapshot?.state ?? this.#metadataIndexingState;
    const snapshotFullyIndexed =
      bridgeMetrics?.snapshotConfirmed === true &&
      this.#lastSnapshotIndexingState === "complete";

    return {
      safetyResult: this.#safetyResult,
      vaultId: this.#vaultId,
      bridgeMetrics,
      metadataIndexingState: currentIndexingState,
      lastSnapshotIndexingState: this.#lastSnapshotIndexingState,
      snapshotFullyIndexed,
      pendingBufferLength: this.#pendingBuffer.length,
      totalBufferedEventsCaptured: this.#totalBufferedEventsCaptured,
      bufferReconciliationsTriggered: this.#bufferReconciliationsTriggered,
      reconciliationEpoch: this.#reconciliationEpoch,
      staleBufferedEventsInvalidated: this.#staleBufferedEventsInvalidated,
      metadataProgressReadErrorCount:
        monitorSnapshot?.progressReadErrorCount ?? 0,
      lastMetadataProgressError: monitorSnapshot?.lastProgressError ?? null,
      lastSnapshotDiagnosticsCount: this.#lastSnapshotDiagnostics.length,
      lastSnapshotDiagnostics: this.#lastSnapshotDiagnostics,
      lastSnapshotMetadataMetrics: {
        totalMarkdownFiles: readerStats.totalMarkdownFiles,
        indexedFilesCount: readerStats.indexedFilesCount,
        filesWithFrontmatterCount: readerStats.filesWithFrontmatterCount,
        rawFallbackFilesCount: readerStats.rawFallbackFilesCount,
      },
      lastSnapshotMetadataCacheHits: readerStats.metadataCacheHits,
      lastSnapshotRawFallbackHits: readerStats.rawFallbackHits,
    };
  }

  /**
   * Synchronously validates Vault safety and arms the startup event buffer BEFORE
   * registering Obsidian Vault/MetadataCache listeners and BEFORE reading notes.
   */
  prepare(): VaultSafetyCheckResult {
    if (this.#prepared) {
      return this.#safetyResult;
    }

    let resolvedSessionPath: string | undefined;
    try {
      resolvedSessionPath = resolveProducerSessionFilePath(
        this.#options.sessionFilePath,
      );
    } catch {
      resolvedSessionPath = this.#options.sessionFilePath;
    }

    // Mandatory production Vault safety check BEFORE registering listeners, reading notes, or connecting
    const safety = evaluateVaultSafety({
      vaultName: this.#options.vaultPort.getVaultName(),
      vaultBasePath: this.#options.vaultPort.getVaultBasePath(),
      sessionFilePath: resolvedSessionPath,
      additionalBlockedPaths: this.#options.additionalBlockedVaultPaths,
    });
    this.#safetyResult = safety;

    if (!safety.allowed) {
      this.#logger.error("vault_safety.blocked", safety.reason, {
        code: safety.code,
      });
      return safety;
    }

    const vaultId =
      this.#options.vaultIdOverride ??
      deriveVaultId(safety.normalizedVaultName, safety.canonicalVaultPath);
    this.#vaultId = vaultId;

    this.#vaultReader = new ReadOnlyVaultReader({
      vaultPort: this.#options.vaultPort,
      vaultId,
      pluginVersion: this.#options.pluginVersion,
      logger: this.#logger,
      ...(this.#options.referenceDate !== undefined
        ? { referenceDate: this.#options.referenceDate }
        : {}),
      ...(this.#options.now !== undefined ? { now: this.#options.now } : {}),
    });

    this.#prepared = true;
    this.#stopped = false;
    return safety;
  }

  async start(): Promise<VaultSafetyCheckResult> {
    if (this.#started) {
      return this.#safetyResult;
    }

    const safety = this.prepare();
    if (!safety.allowed || this.#vaultId === null) {
      return safety;
    }

    this.#started = true;

    // 1. Wait for MetadataCache indexing with explicit pending/complete/partial states (F-02)
    if (this.#options.metadataReadinessPort !== undefined) {
      this.#metadataMonitor = new MetadataIndexingMonitor({
        port: this.#options.metadataReadinessPort,
        logger: this.#logger,
        ...(this.#options.metadataIndexingTimeoutMs !== undefined
          ? { timeoutMs: this.#options.metadataIndexingTimeoutMs }
          : {}),
        onStateChange: (snap) => {
          this.#metadataIndexingState = snap.state;
        },
        onLateResolved: () => {
          this.#metadataIndexingState = "complete";
          this.#handleLateMetadataResolved();
        },
      });

      const waitResult = await this.#metadataMonitor.waitForInitialIndexing();
      this.#metadataIndexingState = waitResult.state;

      if (waitResult.aborted || this.#stopped) {
        return safety;
      }
    }

    const vaultId = this.#vaultId;
    this.#bridgeClient = new BridgeProducerClient({
      vaultId,
      clientVersion: this.#options.pluginVersion,
      origin: this.#options.origin,
      logger: this.#logger,
      ...(this.#options.ackTimeoutMs !== undefined
        ? { ackTimeoutMs: this.#options.ackTimeoutMs }
        : {}),
      ...(this.#options.handshakeTimeoutMs !== undefined
        ? { handshakeTimeoutMs: this.#options.handshakeTimeoutMs }
        : {}),
      ...(this.#options.reconnectBaseDelayMs !== undefined
        ? { reconnectBaseDelayMs: this.#options.reconnectBaseDelayMs }
        : {}),
      ...(this.#options.reconnectMaxDelayMs !== undefined
        ? { reconnectMaxDelayMs: this.#options.reconnectMaxDelayMs }
        : {}),
      ...(this.#options.now !== undefined ? { now: this.#options.now } : {}),
      loadCredential: () =>
        readProducerSessionCredential({
          ...(this.#options.sessionFilePath !== undefined
            ? { filePath: this.#options.sessionFilePath }
            : {}),
          ...(this.#options.aclVerifier !== undefined
            ? { aclVerifier: this.#options.aclVerifier }
            : {}),
        }),
      buildSnapshot: async (sequence: number) => {
        if (this.#vaultReader === undefined) {
          throw new Error("Vault reader unavailable");
        }
        this.#snapshotInProgress = true;
        this.#reconciliationPending = false;
        this.#activeSnapshotStartOrder = this.#captureOrder;
        this.#activeSnapshotIndexingState =
          this.#metadataMonitor?.getState() ?? this.#metadataIndexingState;
        if (this.#activeSnapshotIndexingState === "complete") {
          this.#pendingLateResolvedReconciliation = false;
        }
        this.#bufferConsistencyUncertain = false;

        try {
          const outcome =
            await this.#vaultReader.buildSnapshotWithMetadata(sequence);
          this.#lastSnapshotDiagnostics = outcome.buildResult.diagnostics;
          this.#lastSnapshotCapturedPaths = outcome.capturedPaths;
          if (outcome.encounteredConcurrentReadDrift) {
            this.#bufferConsistencyUncertain = true;
          }
          return outcome.buildResult.snapshot;
        } catch (error) {
          this.#snapshotInProgress = false;
          throw error;
        }
      },
      onReconciliationRequested: (reason) => {
        this.#invalidateActiveDrainForReconciliation(reason);
      },
      onSnapshotConfirmed: (_snapshot, _status, reason) => {
        this.#handleSnapshotConfirmed(reason);
      },
      onSnapshotRejected: () => {
        this.#snapshotInProgress = false;
        this.#reconciliationPending = false;
      },
      onDisconnected: () => {
        this.#snapshotInProgress = false;
        this.#reconciliationPending = false;
        this.#reconciliationEpoch += 1;
        this.#drainingBuffer = false;
        this.#activeDrainEpoch = null;
        this.#dropBufferedEvents(false);
      },
    });

    if (this.#stopped) {
      return safety;
    }

    await this.#bridgeClient.start();
    return safety;
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    this.#started = false;
    this.#snapshotInProgress = false;
    this.#reconciliationPending = false;
    this.#reconciliationEpoch += 1;
    this.#drainingBuffer = false;
    this.#activeDrainEpoch = null;
    this.#pendingLateResolvedReconciliation = false;

    for (const timer of this.#pendingMetadataTimers.values()) {
      clearTimeout(timer);
    }
    this.#pendingMetadataTimers.clear();

    this.#metadataMonitor?.dispose();
    this.#dropBufferedEvents(false);

    if (this.#bridgeClient !== undefined) {
      await this.#bridgeClient.stop();
    }
    this.#logger.clearSecrets();
  }

  /**
   * Called by Obsidian `metadataCache.on("changed", (file, data, cache))` once frontmatter is indexed.
   */
  handleMetadataChanged(
    file: VaultFileEntry,
    cachedContent?: string,
    cacheOverride?: CachedNoteMetadata | null,
  ): Promise<boolean> {
    this.#cancelPendingDebounce(file.path);
    return this.#routeUpsert(file, cachedContent, cacheOverride);
  }

  /**
   * Called by Obsidian `vault.on("create" | "modify", file)`.
   * During initial sync / active snapshot buffering, captures immediately into the ordered buffer
   * so no edit can hide behind a debounce timer. Once steady-state, uses a short debounce window
   * so `metadataCache.on("changed")` can deliver parsed YAML first without duplicate events.
   */
  handleVaultFileCreateOrModify(file: VaultFileEntry): Promise<boolean> {
    if (!this.#prepared || this.#stopped) {
      return Promise.resolve(false);
    }

    if (this.#shouldBufferIncomingEvent()) {
      this.#cancelPendingDebounce(file.path);
      return this.#bufferUpsert(file);
    }

    if (this.#metadataDebounceMs <= 0) {
      return this.#routeUpsert(file);
    }

    this.#cancelPendingDebounce(file.path);
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        this.#pendingMetadataTimers.delete(file.path);
        void this.#routeUpsert(file).then(resolve);
      }, this.#metadataDebounceMs);
      if (
        typeof timer === "object" &&
        timer !== null &&
        typeof timer.unref === "function"
      ) {
        timer.unref();
      }
      this.#pendingMetadataTimers.set(file.path, timer);
    });
  }

  /**
   * Called by Obsidian `vault.on("rename", (file, oldPath))`.
   */
  handleVaultFileRenamed(
    file: VaultFileEntry,
    oldPath: string,
  ): Promise<boolean> {
    this.#cancelPendingDebounce(oldPath);
    this.#cancelPendingDebounce(file.path);

    if (!this.#prepared || this.#stopped) {
      return Promise.resolve(false);
    }

    if (this.#shouldBufferIncomingEvent()) {
      return this.#bufferRename(file, oldPath);
    }

    const reader = this.#vaultReader;
    const client = this.#bridgeClient;
    if (!this.#started || reader === undefined || client === undefined) {
      return Promise.resolve(false);
    }
    const sendEpoch = this.#reconciliationEpoch;
    return client.enqueueIncrementalEvent((sequence) => {
      if (this.#reconciliationEpoch !== sendEpoch) {
        return Promise.resolve(null);
      }
      return reader.buildNoteRenamed({ file, oldPath, sequence });
    });
  }

  /**
   * Called by Obsidian `vault.on("delete", file)`.
   */
  handleVaultFileDeleted(path: string): Promise<boolean> {
    this.#cancelPendingDebounce(path);

    if (!this.#prepared || this.#stopped) {
      return Promise.resolve(false);
    }

    if (this.#shouldBufferIncomingEvent()) {
      return this.#bufferDelete(path);
    }

    const reader = this.#vaultReader;
    const client = this.#bridgeClient;
    if (!this.#started || reader === undefined || client === undefined) {
      return Promise.resolve(false);
    }
    const sendEpoch = this.#reconciliationEpoch;
    return client.enqueueIncrementalEvent(async (sequence) => {
      if (this.#reconciliationEpoch !== sendEpoch) {
        return null;
      }
      return reader.buildNoteDeleted({ path, sequence });
    });
  }

  requestReconciliation(reason = "manual"): Promise<boolean> {
    if (!this.#started || this.#bridgeClient === undefined) {
      return Promise.resolve(false);
    }
    return this.#bridgeClient.requestSnapshotReconciliation(reason);
  }

  #shouldBufferIncomingEvent(): boolean {
    if (!this.#prepared || this.#stopped) {
      return false;
    }
    // Buffer ALL events from `prepare()` until the initial snapshot is confirmed,
    // during any pending/active snapshot reconciliation window, and while draining the buffer.
    if (!this.#hasCompletedInitialSync) {
      return true;
    }
    if (
      this.#snapshotInProgress ||
      this.#drainingBuffer ||
      this.#reconciliationPending
    ) {
      return true;
    }
    return false;
  }

  #routeUpsert(
    file: VaultFileEntry,
    cachedContent?: string,
    cacheOverride?: CachedNoteMetadata | null,
  ): Promise<boolean> {
    if (!this.#prepared || this.#stopped) {
      return Promise.resolve(false);
    }

    if (this.#shouldBufferIncomingEvent()) {
      return this.#bufferUpsert(file, cachedContent, cacheOverride);
    }

    const reader = this.#vaultReader;
    const client = this.#bridgeClient;
    if (!this.#started || reader === undefined || client === undefined) {
      return Promise.resolve(false);
    }
    const sendEpoch = this.#reconciliationEpoch;
    return client.enqueueIncrementalEvent((sequence) => {
      if (this.#reconciliationEpoch !== sendEpoch) {
        return Promise.resolve(null);
      }
      return reader.buildNoteUpserted({
        file,
        sequence,
        ...(cachedContent !== undefined ? { cachedContent } : {}),
        ...(cacheOverride !== undefined ? { cacheOverride } : {}),
      });
    });
  }

  #bufferUpsert(
    file: VaultFileEntry,
    cachedContent?: string,
    cacheOverride?: CachedNoteMetadata | null,
  ): Promise<boolean> {
    if (!isMarkdownFilePath(file.path)) {
      return Promise.resolve(true);
    }
    const norm = normalizeVaultPath(file.path);
    if (!norm.ok || isExcludedVaultPath(norm.path)) {
      return Promise.resolve(true);
    }

    return new Promise<boolean>((resolve) => {
      this.#pushBufferedEntry({
        captureOrder: ++this.#captureOrder,
        kind: "upsert",
        path: norm.path,
        file,
        ...(cachedContent !== undefined ? { cachedContent } : {}),
        ...(cacheOverride !== undefined ? { cacheOverride } : {}),
        resolvers: [resolve],
      });
    });
  }

  #bufferRename(file: VaultFileEntry, oldPath: string): Promise<boolean> {
    if (!isMarkdownFilePath(file.path) && !isMarkdownFilePath(oldPath)) {
      return Promise.resolve(true);
    }
    const oldNorm = normalizeVaultPath(oldPath);
    const newNorm = normalizeVaultPath(file.path);
    if (!oldNorm.ok || !newNorm.ok || oldNorm.path === newNorm.path) {
      return Promise.resolve(true);
    }
    if (isExcludedVaultPath(oldNorm.path) && isExcludedVaultPath(newNorm.path)) {
      return Promise.resolve(true);
    }

    return new Promise<boolean>((resolve) => {
      this.#pushBufferedEntry({
        captureOrder: ++this.#captureOrder,
        kind: "rename",
        oldPath: oldNorm.path,
        newPath: newNorm.path,
        file,
        resolvers: [resolve],
      });
    });
  }

  #bufferDelete(path: string): Promise<boolean> {
    if (!isMarkdownFilePath(path)) {
      return Promise.resolve(true);
    }
    const norm = normalizeVaultPath(path);
    if (!norm.ok || isExcludedVaultPath(norm.path)) {
      return Promise.resolve(true);
    }

    return new Promise<boolean>((resolve) => {
      this.#pushBufferedEntry({
        captureOrder: ++this.#captureOrder,
        kind: "delete",
        path: norm.path,
        resolvers: [resolve],
      });
    });
  }

  #pushBufferedEntry(entry: BufferedVaultChange): void {
    this.#totalBufferedEventsCaptured += 1;
    if (this.#pendingBuffer.length >= this.#maxBufferedEvents) {
      this.#bufferConsistencyUncertain = true;
      this.#logger.warn(
        "sync.buffer_overflow",
        `Startup/snapshot event buffer exceeded ${this.#maxBufferedEvents} entries; escalating to full snapshot reconciliation`,
        { maxBufferedEvents: this.#maxBufferedEvents },
      );
      this.#pendingBuffer.push(entry);
      return;
    }
    this.#pendingBuffer.push(entry);
  }

  /**
   * Atomically advances the reconciliation epoch whenever a full snapshot reconciliation
   * is requested, invalidating any older in-progress drain batch so stale events can NEVER
   * be emitted after the superseding snapshot.
   */
  #invalidateActiveDrainForReconciliation(reason: string): void {
    this.#reconciliationEpoch += 1;
    this.#reconciliationPending = true;
    if (this.#drainingBuffer) {
      this.#drainingBuffer = false;
      this.#activeDrainEpoch = null;
      this.#logger.info(
        "sync.reconciliation_supersedes_active_drain",
        `Full snapshot reconciliation ("${reason}") superseded an active incremental drain batch (epoch ${this.#reconciliationEpoch})`,
        {
          reason,
          reconciliationEpoch: this.#reconciliationEpoch,
        },
      );
    }
  }

  #handleLateMetadataResolved(): void {
    if (this.#stopped || !this.#started) {
      return;
    }
    const metrics = this.#bridgeClient?.getMetrics();
    if (
      this.#bridgeClient !== undefined &&
      metrics?.handshaked === true &&
      !this.#snapshotInProgress
    ) {
      this.#pendingLateResolvedReconciliation = false;
      this.#bufferReconciliationsTriggered += 1;
      void this.#bridgeClient.requestSnapshotReconciliation(
        "metadata_cache_late_resolved",
      );
      return;
    }
    // Will reconcile immediately after the in-flight partial snapshot finishes
    this.#pendingLateResolvedReconciliation = true;
  }

  #handleSnapshotConfirmed(reason: string): void {
    this.#snapshotInProgress = false;
    this.#reconciliationPending = false;
    this.#lastSnapshotIndexingState = this.#activeSnapshotIndexingState;
    this.#hasCompletedInitialSync = true;

    if (this.#activeSnapshotIndexingState === "partial") {
      this.#logger.warn(
        "sync.partial_snapshot_confirmed",
        `Confirmed snapshot "${reason}" was built while MetadataCache indexing was partial; awaiting late resolution for full reconciliation`,
      );
    }

    // Any buffered entries captured BEFORE `buildSnapshot()` started enumerating
    // are already reflected in the confirmed snapshot.
    const subsumed: BufferedVaultChange[] = [];
    while (
      this.#pendingBuffer.length > 0 &&
      (this.#pendingBuffer[0]?.captureOrder ?? 0) <=
        this.#activeSnapshotStartOrder
    ) {
      const item = this.#pendingBuffer.shift();
      if (item !== undefined) {
        subsumed.push(item);
      }
    }
    resolveBufferedEntries(subsumed, true);

    // If MetadataCache resolved AFTER a partial snapshot started building, reconcile now
    // so the Bridge projection receives complete metadata.
    if (this.#pendingLateResolvedReconciliation) {
      this.#pendingLateResolvedReconciliation = false;
      const superseded = this.#pendingBuffer.splice(
        0,
        this.#pendingBuffer.length,
      );
      this.#bufferReconciliationsTriggered += 1;
      void this.#bridgeClient
        ?.requestSnapshotReconciliation("metadata_cache_late_resolved")
        .then((ok) => resolveBufferedEntries(superseded, ok));
      return;
    }

    if (this.#pendingBuffer.length === 0 && !this.#bufferConsistencyUncertain) {
      this.#consecutiveBufferReconciliations = 0;
      return;
    }

    void this.#drainPendingBuffer();
  }

  async #drainPendingBuffer(): Promise<void> {
    if (this.#drainingBuffer || this.#stopped) {
      return;
    }
    const batchEpoch = this.#reconciliationEpoch;
    this.#drainingBuffer = true;
    this.#activeDrainEpoch = batchEpoch;

    try {
      while (
        !this.#stopped &&
        this.#reconciliationEpoch === batchEpoch &&
        (this.#pendingBuffer.length > 0 || this.#bufferConsistencyUncertain)
      ) {
        const client = this.#bridgeClient;
        const reader = this.#vaultReader;
        if (
          client === undefined ||
          reader === undefined ||
          !client.getMetrics().handshaked ||
          !client.getMetrics().snapshotConfirmed
        ) {
          this.#dropBufferedEvents(false);
          return;
        }

        const batch = this.#pendingBuffer.splice(0, this.#pendingBuffer.length);
        const uncertain = this.#bufferConsistencyUncertain;
        this.#bufferConsistencyUncertain = false;

        const plan = buildBufferDrainPlan(
          batch,
          this.#lastSnapshotCapturedPaths,
          uncertain,
        );

        if (plan.mode === "reconcile") {
          this.#consecutiveBufferReconciliations += 1;
          this.#bufferReconciliationsTriggered += 1;
          this.#logger.warn(
            "sync.buffer_reconciliation_triggered",
            `Escalating buffered changes to full snapshot reconciliation (${plan.reason})`,
            {
              reason: plan.reason,
              bufferedCount: batch.length,
              attempt: this.#consecutiveBufferReconciliations,
            },
          );

          if (
            this.#consecutiveBufferReconciliations >
            MAX_CONSECUTIVE_BUFFER_RECONCILIATIONS
          ) {
            resolveBufferedEntries(batch, false);
            return;
          }

          // Release draining flag before triggering snapshot so any new edits during
          // the reconciliation snapshot are captured via #snapshotInProgress / #reconciliationPending.
          if (this.#activeDrainEpoch === batchEpoch) {
            this.#drainingBuffer = false;
            this.#activeDrainEpoch = null;
          }
          const reconciledOk = await client.requestSnapshotReconciliation(
            `buffer_${plan.reason}`,
          );
          resolveBufferedEntries(batch, reconciledOk);
          return;
        }

        this.#consecutiveBufferReconciliations = 0;

        for (let i = 0; i < plan.events.length; i += 1) {
          const item = plan.events[i];
          if (item === undefined) {
            continue;
          }

          // F-05 Guard BEFORE enqueueing: if a newer reconciliation superseded this epoch,
          // invalidate all remaining items immediately and NEVER send them after the snapshot.
          if (this.#reconciliationEpoch !== batchEpoch) {
            const staleRemaining = plan.events.slice(i);
            this.#staleBufferedEventsInvalidated += staleRemaining.length;
            this.#logger.info(
              "sync.stale_drain_batch_invalidated",
              `Invalidated ${staleRemaining.length} stale buffered event(s) from superseded epoch ${batchEpoch}`,
              {
                batchEpoch,
                currentEpoch: this.#reconciliationEpoch,
                invalidatedCount: staleRemaining.length,
              },
            );
            resolveBufferedEntries(staleRemaining, false);
            return;
          }

          if (
            this.#stopped ||
            !client.getMetrics().handshaked ||
            !client.getMetrics().snapshotConfirmed
          ) {
            resolveBufferedEntries(plan.events.slice(i), false);
            this.#dropBufferedEvents(false);
            return;
          }

          let readFailedDuringDrain = false;
          let invalidatedBeforeWire = false;
          const ok = await client.enqueueIncrementalEvent(async (sequence) => {
            // F-05 Guard INSIDE serialized queue callback: guarantees zero wire emission
            // even if reconciliation occurred while this job waited in the queue.
            if (this.#reconciliationEpoch !== batchEpoch) {
              invalidatedBeforeWire = true;
              return null;
            }
            if (item.kind === "upsert") {
              try {
                return await reader.buildNoteUpserted({
                  file: item.file,
                  sequence,
                  ...(item.cachedContent !== undefined
                    ? { cachedContent: item.cachedContent }
                    : {}),
                  ...(item.cacheOverride !== undefined
                    ? { cacheOverride: item.cacheOverride }
                    : {}),
                });
              } catch {
                // File vanished or changed concurrently during drain; escalate to full reconciliation
                readFailedDuringDrain = true;
                return null;
              }
            }
            if (item.kind === "rename") {
              return reader.buildNoteRenamed({
                file: item.file,
                oldPath: item.oldPath,
                sequence,
              });
            }
            return reader.buildNoteDeleted({ path: item.path, sequence });
          });

          // F-05 Guard AFTER in-flight event settles: if reconciliation was requested while
          // this item was in flight (or before wire), stop draining this old batch immediately!
          if (invalidatedBeforeWire || this.#reconciliationEpoch !== batchEpoch) {
            const staleFrom = invalidatedBeforeWire ? i : i + 1;
            const staleRemaining = plan.events.slice(staleFrom);
            if (!invalidatedBeforeWire) {
              for (const resolve of item.resolvers) {
                resolve(ok);
              }
            }
            if (staleRemaining.length > 0) {
              this.#staleBufferedEventsInvalidated += staleRemaining.length;
              this.#logger.info(
                "sync.stale_drain_batch_invalidated",
                `Invalidated ${staleRemaining.length} stale buffered event(s) after in-flight item due to reconciliation epoch ${this.#reconciliationEpoch}`,
                {
                  batchEpoch,
                  currentEpoch: this.#reconciliationEpoch,
                  invalidatedCount: staleRemaining.length,
                },
              );
              resolveBufferedEntries(staleRemaining, false);
            }
            return;
          }

          if (readFailedDuringDrain) {
            const remaining = plan.events.slice(i);
            this.#bufferReconciliationsTriggered += 1;
            if (this.#activeDrainEpoch === batchEpoch) {
              this.#drainingBuffer = false;
              this.#activeDrainEpoch = null;
            }
            const reconciledOk = await client.requestSnapshotReconciliation(
              "buffer_drain_read_drift",
            );
            resolveBufferedEntries(remaining, reconciledOk);
            return;
          }

          for (const resolve of item.resolvers) {
            resolve(ok);
          }

          if (!ok) {
            // Connection dropped or Bridge rejected event during drain:
            // do not replay remaining buffered items; reconnect or snapshot reconciliation recovers state.
            resolveBufferedEntries(plan.events.slice(i + 1), false);
            this.#dropBufferedEvents(false);
            return;
          }
        }
      }
    } finally {
      if (this.#activeDrainEpoch === batchEpoch) {
        this.#drainingBuffer = false;
        this.#activeDrainEpoch = null;
      }
    }
  }

  #dropBufferedEvents(outcome: boolean): void {
    this.#bufferConsistencyUncertain = false;
    const dropped = this.#pendingBuffer.splice(0, this.#pendingBuffer.length);
    resolveBufferedEntries(dropped, outcome);
  }

  #cancelPendingDebounce(path: string): void {
    const existing = this.#pendingMetadataTimers.get(path);
    if (existing !== undefined) {
      clearTimeout(existing);
      this.#pendingMetadataTimers.delete(path);
    }
  }
}
