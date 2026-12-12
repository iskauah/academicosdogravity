import type { PluginLogger } from "./plugin-logger.js";

export type MetadataIndexingState = "pending" | "complete" | "partial";

export interface MetadataIndexingSnapshot {
  readonly state: MetadataIndexingState;
  readonly indexedFiles: number | null;
  readonly totalMarkdownFiles: number | null;
  readonly resolvedEventReceived: boolean;
  readonly timedOut: boolean;
  readonly disposed: boolean;
  readonly progressReadErrorCount: number;
  readonly lastProgressError: string | null;
}

export interface MetadataIndexingWaitResult {
  readonly state: MetadataIndexingState;
  readonly aborted: boolean;
  readonly indexedFiles: number | null;
  readonly totalMarkdownFiles: number | null;
  readonly lastProgressError: string | null;
}

export interface MetadataCacheReadinessPort {
  /** Returns counts of total Markdown files and files currently present in MetadataCache. */
  readonly getIndexingProgress: () => {
    readonly totalMarkdownFiles: number;
    readonly indexedFiles: number;
  };
  /** Subscribes to MetadataCache `resolved` events and returns an unsubscribe cleanup function. */
  readonly subscribeResolved: (callback: () => void) => () => void;
}

export interface MetadataIndexingMonitorOptions {
  readonly port: MetadataCacheReadinessPort;
  readonly logger: PluginLogger;
  readonly timeoutMs?: number;
  readonly onLateResolved?: () => void;
  readonly onStateChange?: (snapshot: MetadataIndexingSnapshot) => void;
}

type ProgressReadResult =
  | {
      readonly ok: true;
      readonly totalMarkdownFiles: number;
      readonly indexedFiles: number;
    }
  | {
      readonly ok: false;
      readonly errorMessage: string;
    };

/**
 * Tracks Obsidian MetadataCache indexing readiness with explicit observable states:
 * - `pending`: waiting for initial indexing completion.
 * - `complete`: valid progress read confirms all files indexed or `resolved` confirmed completion.
 * - `partial`: timeout reached without verified completion (never treated as complete).
 *
 * Fail-closed guarantee (F-06):
 * - Any exception or invalid count returned by `getIndexingProgress()` is NEVER interpreted
 *   as `0/0` or `complete`. State stays conservative (`pending`/`partial`), an explicit
 *   diagnostic is logged, and subsequent `resolved` events can recover cleanly once reading succeeds.
 */
export class MetadataIndexingMonitor {
  readonly #options: MetadataIndexingMonitorOptions;
  readonly #timeoutMs: number;

  #state: MetadataIndexingState = "pending";
  #resolvedEventReceived = false;
  #timedOut = false;
  #disposed = false;
  #progressReadErrorCount = 0;
  #lastProgressError: string | null = null;
  #unsubscribeResolved: (() => void) | undefined;
  #timeoutTimer: ReturnType<typeof setTimeout> | undefined;
  #waitPromise: Promise<MetadataIndexingWaitResult> | undefined;
  #settleWait: ((result: MetadataIndexingWaitResult) => void) | undefined;

  constructor(options: MetadataIndexingMonitorOptions) {
    this.#options = options;
    this.#timeoutMs = options.timeoutMs ?? 1_500;
  }

  getState(): MetadataIndexingState {
    return this.#state;
  }

  getSnapshot(): MetadataIndexingSnapshot {
    const progress = this.#readProgress();
    return {
      state: this.#state,
      indexedFiles: progress.ok ? progress.indexedFiles : null,
      totalMarkdownFiles: progress.ok ? progress.totalMarkdownFiles : null,
      resolvedEventReceived: this.#resolvedEventReceived,
      timedOut: this.#timedOut,
      disposed: this.#disposed,
      progressReadErrorCount: this.#progressReadErrorCount,
      lastProgressError: progress.ok
        ? this.#lastProgressError
        : progress.errorMessage,
    };
  }

  /**
   * Starts waiting for initial MetadataCache indexing without check-then-subscribe races.
   * Safe to call once; subsequent calls return the same initial wait promise.
   */
  waitForInitialIndexing(): Promise<MetadataIndexingWaitResult> {
    if (this.#waitPromise !== undefined) {
      return this.#waitPromise;
    }

    if (this.#disposed) {
      const progress = this.#readProgress();
      return Promise.resolve({
        state: this.#state,
        aborted: true,
        indexedFiles: progress.ok ? progress.indexedFiles : null,
        totalMarkdownFiles: progress.ok ? progress.totalMarkdownFiles : null,
        lastProgressError: progress.ok
          ? this.#lastProgressError
          : progress.errorMessage,
      });
    }

    this.#waitPromise = new Promise<MetadataIndexingWaitResult>((resolve) => {
      this.#settleWait = resolve;

      // 1. Register `resolved` listener FIRST to eliminate any race between checking cache
      //    state and subscribing to the `resolved` event.
      this.#unsubscribeResolved = this.#options.port.subscribeResolved(() => {
        this.#handleResolvedEvent();
      });

      // If `resolved` fired synchronously during subscribe, state is already complete.
      if (this.#state === "complete" || this.#disposed) {
        return;
      }

      // 2. Inspect current cache state AFTER listener registration (fail-closed on read errors).
      const progress = this.#readProgress();
      if (!progress.ok) {
        this.#recordProgressReadFailure(
          "metadata_cache.progress_read_failed",
          progress.errorMessage,
        );
      } else {
        this.#lastProgressError = null;
        const alreadyIndexed =
          progress.totalMarkdownFiles === 0 ||
          progress.indexedFiles === progress.totalMarkdownFiles;

        if (alreadyIndexed) {
          this.#state = "complete";
          this.#options.logger.info(
            "metadata_cache.indexing_complete",
            "MetadataCache already indexed before initial sync",
            {
              indexedFiles: progress.indexedFiles,
              totalMarkdownFiles: progress.totalMarkdownFiles,
            },
          );
          this.#notifyState();
          this.#finishWait(false, progress);
          return;
        }
      }

      // 3. Still pending: start explicit partial-indexing timeout while keeping `resolved` active.
      this.#notifyState();
      this.#timeoutTimer = setTimeout(() => {
        this.#timeoutTimer = undefined;
        if (this.#disposed || this.#state !== "pending") {
          return;
        }
        this.#timedOut = true;
        this.#state = "partial";
        const current = this.#readProgress();
        if (!current.ok) {
          this.#recordProgressReadFailure(
            "metadata_cache.timeout_progress_read_failed",
            current.errorMessage,
          );
        }
        this.#options.logger.warn(
          "metadata_cache.indexing_partial_timeout",
          `MetadataCache did not resolve within ${this.#timeoutMs}ms; proceeding in explicit partial state pending late resolution`,
          {
            timeoutMs: this.#timeoutMs,
            indexedFiles: current.ok ? current.indexedFiles : null,
            totalMarkdownFiles: current.ok ? current.totalMarkdownFiles : null,
            progressReadErrorCount: this.#progressReadErrorCount,
          },
        );
        this.#notifyState();
        this.#finishWait(false, current);
      }, this.#timeoutMs);
      if (
        typeof this.#timeoutTimer === "object" &&
        this.#timeoutTimer !== null &&
        typeof this.#timeoutTimer.unref === "function"
      ) {
        this.#timeoutTimer.unref();
      }
    });

    return this.#waitPromise;
  }

  /**
   * Immediately cancels any pending wait timer, unsubscribes the `resolved` listener,
   * and aborts an in-flight `waitForInitialIndexing()` call cleanly on plugin unload.
   */
  dispose(): void {
    if (this.#disposed) {
      return;
    }
    this.#disposed = true;

    if (this.#timeoutTimer !== undefined) {
      clearTimeout(this.#timeoutTimer);
      this.#timeoutTimer = undefined;
    }

    if (this.#unsubscribeResolved !== undefined) {
      try {
        this.#unsubscribeResolved();
      } finally {
        this.#unsubscribeResolved = undefined;
      }
    }

    this.#notifyState();
    this.#finishWait(true);
  }

  #handleResolvedEvent(): void {
    if (this.#disposed) {
      return;
    }

    const current = this.#readProgress();
    if (!current.ok) {
      // Fail-closed: NEVER interpret a progress read failure during `resolved` as complete.
      // Keep the listener active so a later `resolved` event can recover once reading works.
      this.#recordProgressReadFailure(
        "metadata_cache.resolved_progress_read_failed",
        current.errorMessage,
      );
      return;
    }

    this.#lastProgressError = null;
    const allIndexed =
      current.totalMarkdownFiles === 0 ||
      current.indexedFiles === current.totalMarkdownFiles;

    if (!allIndexed) {
      // Obsidian Desktop can emit intermediate `resolved` events during cold vault boot
      // before all Markdown files have entered MetadataCache; do not declare `complete` prematurely.
      this.#options.logger.info(
        "metadata_cache.resolved_incomplete_batch",
        "MetadataCache emitted resolved before all Markdown files were indexed; continuing to monitor",
        {
          state: this.#state,
          indexedFiles: current.indexedFiles,
          totalMarkdownFiles: current.totalMarkdownFiles,
        },
      );
      this.#notifyState();
      return;
    }

    const wasPartial = this.#state === "partial";
    const wasPending = this.#state === "pending";
    this.#resolvedEventReceived = true;

    if (this.#timeoutTimer !== undefined) {
      clearTimeout(this.#timeoutTimer);
      this.#timeoutTimer = undefined;
    }

    if (wasPending) {
      this.#state = "complete";
      this.#options.logger.info(
        "metadata_cache.indexing_complete",
        "MetadataCache resolved before timeout",
        {
          indexedFiles: current.indexedFiles,
          totalMarkdownFiles: current.totalMarkdownFiles,
        },
      );
      this.#notifyState();
      this.#finishWait(false, current);
      return;
    }

    if (wasPartial) {
      this.#state = "complete";
      this.#options.logger.info(
        "metadata_cache.resolved_after_partial",
        "MetadataCache resolved after partial timeout; triggering full snapshot reconciliation",
        {
          indexedFiles: current.indexedFiles,
          totalMarkdownFiles: current.totalMarkdownFiles,
        },
      );
      this.#notifyState();
      this.#options.onLateResolved?.();
    }
  }

  #finishWait(aborted: boolean, preRead?: ProgressReadResult): void {
    const settle = this.#settleWait;
    if (settle === undefined) {
      return;
    }
    this.#settleWait = undefined;
    const progress = preRead ?? this.#readProgress();
    settle({
      state: this.#state,
      aborted,
      indexedFiles: progress.ok ? progress.indexedFiles : null,
      totalMarkdownFiles: progress.ok ? progress.totalMarkdownFiles : null,
      lastProgressError: progress.ok
        ? this.#lastProgressError
        : progress.errorMessage,
    });
  }

  #readProgress(): ProgressReadResult {
    try {
      const raw = this.#options.port.getIndexingProgress();
      if (
        raw === null ||
        typeof raw !== "object" ||
        !Number.isInteger(raw.totalMarkdownFiles) ||
        raw.totalMarkdownFiles < 0 ||
        !Number.isInteger(raw.indexedFiles) ||
        raw.indexedFiles < 0
      ) {
        return {
          ok: false,
          errorMessage:
            "MetadataCache getIndexingProgress() returned non-integer or negative counts",
        };
      }
      if (raw.indexedFiles > raw.totalMarkdownFiles) {
        return {
          ok: false,
          errorMessage: `MetadataCache getIndexingProgress() returned impossible bounds (indexedFiles=${raw.indexedFiles} > totalMarkdownFiles=${raw.totalMarkdownFiles})`,
        };
      }
      return {
        ok: true,
        totalMarkdownFiles: raw.totalMarkdownFiles,
        indexedFiles: raw.indexedFiles,
      };
    } catch (error) {
      return {
        ok: false,
        errorMessage:
          error instanceof Error
            ? error.message
            : "Unexpected failure while reading MetadataCache indexing progress",
      };
    }
  }

  #recordProgressReadFailure(event: string, errorMessage: string): void {
    this.#progressReadErrorCount += 1;
    this.#lastProgressError = errorMessage;
    this.#options.logger.warn(
      event,
      `Failed to read MetadataCache indexing progress (fail-closed, staying in "${this.#state}"): ${errorMessage}`,
      {
        state: this.#state,
        progressReadErrorCount: this.#progressReadErrorCount,
      },
    );
    this.#notifyState();
  }

  #notifyState(): void {
    this.#options.onStateChange?.(this.getSnapshot());
  }
}
