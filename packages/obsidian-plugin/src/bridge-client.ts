import { randomUUID } from "node:crypto";
import {
  BridgeStatusSchema,
  HandshakeRequestSchema,
  HandshakeResponseSchema,
  PROTOCOL_VERSION,
  ProtocolErrorSchema,
  type BridgeStatus,
  type NoteDeleted,
  type NoteRenamed,
  type NoteUpserted,
  type ProtocolError,
  type VaultId,
  type VaultSnapshot,
} from "@academic-os/contracts";
import { WebSocket, type RawData } from "ws";
import type { PluginLogger } from "./plugin-logger.js";
import type {
  ProducerSessionCredential,
  SessionCredentialReadResult,
} from "./session-credential-reader.js";

export type OutgoingProducerMessage =
  | VaultSnapshot
  | NoteUpserted
  | NoteRenamed
  | NoteDeleted;

export type BridgeConnectionState =
  | "stopped"
  | "connecting"
  | "connected"
  | "reconnecting";

export interface BridgeClientMetrics {
  readonly state: BridgeConnectionState;
  readonly handshaked: boolean;
  readonly snapshotConfirmed: boolean;
  readonly sequence: number;
  readonly queueLength: number;
  readonly currentInFlight: number;
  readonly maxObservedInFlight: number;
  readonly snapshotsConfirmedCount: number;
  readonly eventsConfirmedCount: number;
  readonly reconnectAttempts: number;
  readonly lastConfirmedSnapshotId: string | null;
  readonly lastBridgeState: BridgeStatus["state"] | null;
  readonly lastErrorCode: string | null;
  readonly observedOrigin: string | null;
  readonly connectedPort: number | null;
}

export interface BridgeProducerClientOptions {
  readonly vaultId: VaultId;
  readonly clientVersion: string;
  readonly loadCredential: () => SessionCredentialReadResult;
  readonly buildSnapshot: (sequence: number) => Promise<VaultSnapshot>;
  readonly logger: PluginLogger;
  readonly origin?: string | undefined;
  readonly ackTimeoutMs?: number;
  readonly handshakeTimeoutMs?: number;
  readonly reconnectBaseDelayMs?: number;
  readonly reconnectMaxDelayMs?: number;
  readonly now?: () => number;
  readonly onStateChange?: (metrics: BridgeClientMetrics) => void;
  readonly onSnapshotConfirmed?: (
    snapshot: VaultSnapshot,
    status: BridgeStatus,
    reason: string,
  ) => void;
  readonly onSnapshotRejected?: (reason: string) => void;
  readonly onReconciliationRequested?: (reason: string) => void;
  readonly onDisconnected?: (closeCode: number) => void;
}

type QueuedJob =
  | {
      readonly kind: "snapshot";
      readonly reason: string;
      readonly resolve: (ok: boolean) => void;
    }
  | {
      readonly kind: "event";
      readonly build: (sequence: number) => Promise<NoteUpserted | NoteRenamed | NoteDeleted | null>;
      readonly resolve: (ok: boolean) => void;
    };

interface InFlightWaiter {
  readonly kind: "snapshot" | "event";
  readonly expectedSequence: number;
  readonly expectedSnapshotId?: string;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly onConfirm: (status: BridgeStatus) => void;
  readonly onReject: (reason: {
    readonly type: "protocol_error" | "timeout" | "disconnected";
    readonly error?: ProtocolError;
    readonly message: string;
  }) => void;
}

function rawDataToString(data: RawData): string {
  if (typeof data === "string") {
    return data;
  }
  if (Buffer.isBuffer(data)) {
    return data.toString("utf8");
  }
  if (Array.isArray(data)) {
    return Buffer.concat(data).toString("utf8");
  }
  return Buffer.from(data).toString("utf8");
}

/**
 * Serialized, single-in-flight WebSocket producer client for Local Bridge (Protocol v1.0.0).
 *
 * Enforces Mission 005.1 / 005.3 / 006 invariants:
 * - Authenticates exclusively via producerToken (never persisted to saveData or Vault).
 * - Sends Origin (window.location.origin = app://obsidian.md in Obsidian Desktop).
 * - Maintains a serialized FIFO queue with strictly 1 message in flight (no pipelining).
 * - Never sends incremental events before handshake + confirmed initial snapshot.
 * - On disconnect, timeout, degraded status, or conflict error, drops unconfirmed
 *   incremental messages and reconciles state with a fresh full VaultSnapshot.
 */
export class BridgeProducerClient {
  readonly #options: BridgeProducerClientOptions;
  readonly #ackTimeoutMs: number;
  readonly #handshakeTimeoutMs: number;
  readonly #reconnectBaseDelayMs: number;
  readonly #reconnectMaxDelayMs: number;
  readonly #now: () => number;

  #ws: WebSocket | undefined;
  #state: BridgeConnectionState = "stopped";
  #stopped = true;
  #handshaked = false;
  #snapshotConfirmed = false;
  #sequence = 0;

  readonly #queue: QueuedJob[] = [];
  #draining = false;
  #inFlightWaiter: InFlightWaiter | undefined;
  #currentInFlight = 0;
  #maxObservedInFlight = 0;
  #snapshotsConfirmedCount = 0;
  #eventsConfirmedCount = 0;
  #reconnectAttempts = 0;
  #reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  #lastConfirmedSnapshotId: string | null = null;
  #lastBridgeState: BridgeStatus["state"] | null = null;
  #lastErrorCode: string | null = null;
  #connectedPort: number | null = null;

  constructor(options: BridgeProducerClientOptions) {
    this.#options = options;
    this.#ackTimeoutMs = options.ackTimeoutMs ?? 5_000;
    this.#handshakeTimeoutMs = options.handshakeTimeoutMs ?? 5_000;
    this.#reconnectBaseDelayMs = options.reconnectBaseDelayMs ?? 1_000;
    this.#reconnectMaxDelayMs = options.reconnectMaxDelayMs ?? 10_000;
    this.#now = options.now ?? (() => Date.now());
  }

  getMetrics(): BridgeClientMetrics {
    return {
      state: this.#state,
      handshaked: this.#handshaked,
      snapshotConfirmed: this.#snapshotConfirmed,
      sequence: this.#sequence,
      queueLength: this.#queue.length,
      currentInFlight: this.#currentInFlight,
      maxObservedInFlight: this.#maxObservedInFlight,
      snapshotsConfirmedCount: this.#snapshotsConfirmedCount,
      eventsConfirmedCount: this.#eventsConfirmedCount,
      reconnectAttempts: this.#reconnectAttempts,
      lastConfirmedSnapshotId: this.#lastConfirmedSnapshotId,
      lastBridgeState: this.#lastBridgeState,
      lastErrorCode: this.#lastErrorCode,
      observedOrigin: this.#options.origin ?? null,
      connectedPort: this.#connectedPort,
    };
  }

  /**
   * Starts the producer client, connects to Local Bridge, completes handshake,
   * and triggers initial snapshot synchronization. Reconnects automatically on drop.
   */
  async start(): Promise<void> {
    if (!this.#stopped) {
      return;
    }
    this.#stopped = false;
    this.#reconnectAttempts = 0;
    await this.#connectAndSync("initial_connect");
  }

  /**
   * Cleanly stops the client, cancels reconnect timers, rejects pending waiters,
   * closes the WebSocket, and clears secret material from logger.
   */
  async stop(): Promise<void> {
    this.#stopped = true;
    this.#state = "stopped";
    this.#handshaked = false;
    this.#snapshotConfirmed = false;
    this.#connectedPort = null;

    if (this.#reconnectTimer !== undefined) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = undefined;
    }

    this.#failInFlight("disconnected", "Plugin bridge client stopping");
    this.#flushQueue(false);

    const socket = this.#ws;
    this.#ws = undefined;
    if (socket !== undefined) {
      await new Promise<void>((resolve) => {
        if (
          socket.readyState === WebSocket.CLOSED ||
          socket.readyState === WebSocket.CLOSING
        ) {
          resolve();
          return;
        }
        const safetyTimer = setTimeout(() => {
          socket.terminate();
          resolve();
        }, 1_000);
        socket.once("close", () => {
          clearTimeout(safetyTimer);
          resolve();
        });
        socket.close(1000, "Plugin unloading");
      });
    }

    this.#notifyState();
  }

  /**
   * Enqueues an incremental event builder.
   * Silently skipped (resolves `false`) if not yet connected & snapshot-confirmed,
   * because the upcoming full snapshot reconciliation will include the latest Vault state.
   */
  enqueueIncrementalEvent(
    build: (
      sequence: number,
    ) => Promise<NoteUpserted | NoteRenamed | NoteDeleted | null>,
  ): Promise<boolean> {
    if (this.#stopped || !this.#handshaked || !this.#snapshotConfirmed) {
      return Promise.resolve(false);
    }

    return new Promise<boolean>((resolve) => {
      this.#queue.push({ kind: "event", build, resolve });
      this.#notifyState();
      void this.#drainQueue();
    });
  }

  /**
   * Enqueues a full snapshot reconciliation, clearing any superseded queued incremental events.
   */
  requestSnapshotReconciliation(reason: string): Promise<boolean> {
    if (this.#stopped || !this.#handshaked) {
      return Promise.resolve(false);
    }

    this.#options.onReconciliationRequested?.(reason);

    // Discard pending unconfirmed incremental events because full snapshot supersedes them
    const pendingEvents = this.#queue.splice(0, this.#queue.length);
    for (const job of pendingEvents) {
      job.resolve(false);
    }

    return new Promise<boolean>((resolve) => {
      this.#queue.push({ kind: "snapshot", reason, resolve });
      this.#notifyState();
      void this.#drainQueue();
    });
  }

  async #connectAndSync(reason: string): Promise<void> {
    if (this.#stopped) {
      return;
    }

    this.#state = this.#reconnectAttempts > 0 ? "reconnecting" : "connecting";
    this.#handshaked = false;
    this.#snapshotConfirmed = false;
    this.#connectedPort = null;
    this.#notifyState();

    const credResult = this.#options.loadCredential();
    if (!credResult.ok) {
      this.#lastErrorCode = credResult.code;
      this.#options.logger.warn(
        "bridge_client.credential_unavailable",
        credResult.reason,
        { code: credResult.code },
      );
      this.#scheduleReconnect();
      return;
    }

    const credential = credResult.credential;
    // Register secret immediately so it can NEVER leak into logs or error diagnostics
    this.#options.logger.registerSecret(credential.producerToken);

    let ws: WebSocket;
    try {
      ws = await this.#openAuthenticatedSocket(credential);
    } catch (error) {
      const msg =
        error instanceof Error ? error.message : "Failed to connect to Local Bridge";
      this.#lastErrorCode = "CONNECTION_FAILED";
      this.#options.logger.warn(
        "bridge_client.connect_failed",
        `Local Bridge connection failed: ${msg}`,
        { port: credential.port },
      );
      this.#scheduleReconnect();
      return;
    }

    if (this.#stopped) {
      ws.close(1000, "Plugin stopped during connect");
      return;
    }

    this.#ws = ws;
    this.#connectedPort = credential.port;
    this.#attachSocketListeners(ws);

    const handshakeOk = await this.#performHandshake(ws);
    if (!handshakeOk || this.#stopped) {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close(1000, "Handshake did not succeed");
      }
      if (!this.#stopped) {
        this.#scheduleReconnect();
      }
      return;
    }

    this.#handshaked = true;
    this.#state = "connected";
    this.#sequence = 0; // Fresh connection epoch starts at sequence 1 on initial snapshot
    this.#reconnectAttempts = 0;
    this.#notifyState();

    this.#options.logger.info(
      "bridge_client.connected",
      `Authenticated handshake accepted by Local Bridge (${reason})`,
      {
        port: credential.port,
        origin: this.#options.origin ?? null,
      },
    );

    await this.requestSnapshotReconciliation(reason);
  }

  #openAuthenticatedSocket(
    credential: ProducerSessionCredential,
  ): Promise<WebSocket> {
    return new Promise<WebSocket>((resolve, reject) => {
      const headers: Record<string, string> = {
        Authorization: `Bearer ${credential.producerToken}`,
      };
      if (this.#options.origin !== undefined && this.#options.origin.length > 0) {
        headers["Origin"] = this.#options.origin;
      }

      const ws = new WebSocket(credential.wsUrl, { headers });
      let settled = false;

      const finish = (cb: () => void): void => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          cb();
        }
      };

      const timer = setTimeout(() => {
        finish(() => {
          ws.terminate();
          reject(new Error("WebSocket upgrade timed out"));
        });
      }, this.#handshakeTimeoutMs);

      ws.once("open", () => finish(() => resolve(ws)));
      ws.once("unexpected-response", (_req, res) => {
        res.resume();
        finish(() => {
          reject(
            new Error(
              `Local Bridge rejected WebSocket upgrade with HTTP ${res.statusCode ?? 0}`,
            ),
          );
        });
      });
      ws.once("error", (err) => {
        finish(() => reject(err));
      });
    });
  }

  #performHandshake(ws: WebSocket): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      const req = HandshakeRequestSchema.parse({
        type: "handshake.request",
        protocolVersion: PROTOCOL_VERSION,
        messageId: randomUUID(),
        timestamp: new Date(this.#now()).toISOString(),
        clientKind: "obsidian-plugin",
        clientVersion: this.#options.clientVersion,
        capabilities: [
          "vault.snapshot.read",
          "vault.events.stream",
          "bridge.status.read",
        ],
      });

      let settled = false;
      const done = (ok: boolean): void => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          ws.off("message", onMessage);
          ws.off("close", onClose);
          resolve(ok);
        }
      };

      const timer = setTimeout(() => {
        this.#lastErrorCode = "HANDSHAKE_TIMEOUT";
        this.#options.logger.warn(
          "bridge_client.handshake_timeout",
          "Timed out waiting for Local Bridge handshake.response",
        );
        done(false);
      }, this.#handshakeTimeoutMs);

      const onClose = (): void => {
        done(false);
      };

      const onMessage = (raw: RawData): void => {
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(rawDataToString(raw));
        } catch {
          return;
        }
        const response = HandshakeResponseSchema.safeParse(parsedJson);
        if (!response.success) {
          return;
        }
        if (response.data.status === "accepted") {
          done(true);
        } else {
          this.#lastErrorCode = response.data.error.code;
          this.#options.logger.error(
            "bridge_client.handshake_rejected",
            `Local Bridge rejected plugin handshake: ${response.data.error.message}`,
            { code: response.data.error.code },
          );
          done(false);
        }
      };

      ws.on("message", onMessage);
      ws.once("close", onClose);
      ws.send(JSON.stringify(req));
    });
  }

  #attachSocketListeners(ws: WebSocket): void {
    ws.on("message", (raw: RawData) => {
      if (ws !== this.#ws || !this.#handshaked) {
        return;
      }
      this.#handleIncomingFrame(raw);
    });

    ws.on("close", (code: number) => {
      if (ws !== this.#ws) {
        return;
      }
      this.#ws = undefined;
      this.#handshaked = false;
      this.#snapshotConfirmed = false;
      this.#connectedPort = null;

      this.#failInFlight(
        "disconnected",
        `WebSocket closed unexpectedly (code ${code})`,
      );
      // Never replay unconfirmed incremental events across disconnects; full snapshot reconciles on reconnect.
      this.#flushQueue(false);

      if (!this.#stopped) {
        this.#options.logger.warn(
          "bridge_client.disconnected",
          `Disconnected from Local Bridge (code ${code}); scheduling reconnect and full snapshot reconciliation`,
          { closeCode: code },
        );
        this.#options.onDisconnected?.(code);
        this.#scheduleReconnect();
      }
      this.#notifyState();
    });

    ws.on("error", () => {
      if (ws !== this.#ws) {
        return;
      }
      this.#options.logger.warn(
        "bridge_client.socket_error",
        "WebSocket transport error on Local Bridge connection",
      );
    });
  }

  #handleIncomingFrame(raw: RawData): void {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawDataToString(raw));
    } catch {
      return;
    }

    const statusParsed = BridgeStatusSchema.safeParse(parsedJson);
    if (statusParsed.success) {
      const status = statusParsed.data;
      if (status.activeVaultId === this.#options.vaultId) {
        this.#lastBridgeState = status.state;
      }

      const waiter = this.#inFlightWaiter;
      if (
        waiter !== undefined &&
        status.activeVaultId === this.#options.vaultId &&
        status.lastSequence === waiter.expectedSequence &&
        (waiter.expectedSnapshotId === undefined ||
          status.lastSnapshotId === waiter.expectedSnapshotId)
      ) {
        this.#clearInFlight();
        waiter.onConfirm(status);
      }
      this.#notifyState();
      return;
    }

    const errorParsed = ProtocolErrorSchema.safeParse(parsedJson);
    if (errorParsed.success) {
      this.#lastErrorCode = errorParsed.data.code;
      const waiter = this.#inFlightWaiter;
      if (waiter !== undefined) {
        this.#clearInFlight();
        waiter.onReject({
          type: "protocol_error",
          error: errorParsed.data,
          message: errorParsed.data.message,
        });
      }
      this.#notifyState();
    }
  }

  async #drainQueue(): Promise<void> {
    if (this.#draining) {
      return;
    }
    this.#draining = true;

    try {
      while (this.#queue.length > 0 && !this.#stopped) {
        const ws = this.#ws;
        if (ws === undefined || !this.#handshaked || ws.readyState !== WebSocket.OPEN) {
          this.#flushQueue(false);
          break;
        }

        const job = this.#queue.shift();
        if (job === undefined) {
          break;
        }

        if (job.kind === "snapshot") {
          const nextSeq = this.#sequence + 1;
          let snapshot: VaultSnapshot;
          try {
            snapshot = await this.#options.buildSnapshot(nextSeq);
          } catch (error) {
            const msg =
              error instanceof Error ? error.message : "Failed to build snapshot";
            this.#lastErrorCode = "SNAPSHOT_BUILD_FAILED";
            this.#options.logger.error(
              "bridge_client.snapshot_build_failed",
              msg,
            );
            job.resolve(false);
            continue;
          }

          const outcome = await this.#sendAndAwaitConfirmation(
            ws,
            snapshot,
            "snapshot",
            snapshot.sequence,
            snapshot.snapshotId,
          );

          if (outcome.ok) {
            this.#sequence = snapshot.sequence;
            this.#snapshotConfirmed = true;
            this.#snapshotsConfirmedCount += 1;
            this.#lastConfirmedSnapshotId = snapshot.snapshotId;
            this.#lastBridgeState = outcome.status.state;
            this.#options.logger.info(
              "bridge_client.snapshot_confirmed",
              `Snapshot confirmed by Local Bridge (${job.reason})`,
              {
                snapshotId: snapshot.snapshotId,
                sequence: snapshot.sequence,
                courses: snapshot.courses.length,
                assessments: snapshot.assessments.length,
                studySessions: snapshot.studySessions.length,
                nextActions: snapshot.nextActions.length,
              },
            );
            this.#notifyState();
            job.resolve(true);
            this.#options.onSnapshotConfirmed?.(
              snapshot,
              outcome.status,
              job.reason,
            );
          } else {
            this.#snapshotConfirmed = false;
            this.#options.logger.warn(
              "bridge_client.snapshot_rejected",
              `Snapshot was not confirmed: ${outcome.message}`,
              { reason: outcome.type, code: outcome.error?.code ?? null },
            );
            this.#notifyState();
            job.resolve(false);
            this.#options.onSnapshotRejected?.(job.reason);
            if (outcome.type === "timeout" && ws.readyState === WebSocket.OPEN) {
              ws.close(1011, "Snapshot confirmation timeout");
            }
          }
          continue;
        }

        // Incremental event job: requires a confirmed snapshot first
        if (!this.#snapshotConfirmed) {
          job.resolve(false);
          continue;
        }

        const nextSeq = this.#sequence + 1;
        let eventMessage: NoteUpserted | NoteRenamed | NoteDeleted | null;
        try {
          eventMessage = await job.build(nextSeq);
        } catch (error) {
          const msg =
            error instanceof Error ? error.message : "Failed to build event";
          this.#options.logger.warn("bridge_client.event_build_failed", msg);
          job.resolve(false);
          continue;
        }

        if (eventMessage === null) {
          // Deduplicated or excluded path: zero wire traffic, sequence unchanged
          job.resolve(true);
          continue;
        }

        const outcome = await this.#sendAndAwaitConfirmation(
          ws,
          eventMessage,
          "event",
          eventMessage.sequence,
        );

        if (outcome.ok) {
          this.#sequence = eventMessage.sequence;
          this.#eventsConfirmedCount += 1;
          this.#lastBridgeState = outcome.status.state;
          this.#notifyState();
          job.resolve(true);

          // If Bridge flagged state as degraded (e.g., cross-folder NoteRenamed),
          // automatically reconcile with a fresh full snapshot!
          if (outcome.status.state === "degraded") {
            this.#options.logger.warn(
              "bridge_client.degraded_reconciliation_triggered",
              "Local Bridge reported degraded state after incremental event; scheduling full snapshot reconciliation",
              { eventType: eventMessage.type, sequence: eventMessage.sequence },
            );
            void this.requestSnapshotReconciliation("bridge_reported_degraded");
          }
        } else {
          this.#options.logger.warn(
            "bridge_client.event_rejected",
            `Incremental event "${eventMessage.type}" was not confirmed: ${outcome.message}`,
            {
              reason: outcome.type,
              code: outcome.error?.code ?? null,
              sequence: eventMessage.sequence,
            },
          );
          job.resolve(false);

          // Per v1.0.0 operational confirmation rules: on conflict, timeout, or not-connected,
          // do NOT blindly retransmit incremental events; reconcile with a full snapshot instead.
          if (
            outcome.type === "timeout" ||
            outcome.error?.code === "CONFLICT_VERSION_MISMATCH" ||
            outcome.error?.code === "VAULT_NOT_CONNECTED"
          ) {
            this.#snapshotConfirmed = false;
            this.#notifyState();
            void this.requestSnapshotReconciliation(
              `recovery_${outcome.error?.code ?? outcome.type}`,
            );
          }
        }
      }
    } finally {
      this.#draining = false;
      this.#notifyState();
    }
  }

  #sendAndAwaitConfirmation(
    ws: WebSocket,
    message: OutgoingProducerMessage,
    kind: "snapshot" | "event",
    expectedSequence: number,
    expectedSnapshotId?: string,
  ): Promise<
    | { readonly ok: true; readonly status: BridgeStatus }
    | {
        readonly ok: false;
        readonly type: "protocol_error" | "timeout" | "disconnected";
        readonly error?: ProtocolError;
        readonly message: string;
      }
  > {
    if (ws.readyState !== WebSocket.OPEN) {
      return Promise.resolve({
        ok: false,
        type: "disconnected",
        message: "WebSocket is not open",
      });
    }

    return new Promise((resolve) => {
      this.#currentInFlight += 1;
      if (this.#currentInFlight > this.#maxObservedInFlight) {
        this.#maxObservedInFlight = this.#currentInFlight;
      }

      const timer = setTimeout(() => {
        if (this.#inFlightWaiter?.timer === timer) {
          this.#clearInFlight();
          this.#lastErrorCode = "ACK_TIMEOUT";
          resolve({
            ok: false,
            type: "timeout",
            message: `Timed out waiting for bridge.status confirmation (sequence ${expectedSequence})`,
          });
        }
      }, this.#ackTimeoutMs);

      this.#inFlightWaiter = {
        kind,
        expectedSequence,
        ...(expectedSnapshotId !== undefined ? { expectedSnapshotId } : {}),
        timer,
        onConfirm: (status) => resolve({ ok: true, status }),
        onReject: (reason) => resolve({ ok: false, ...reason }),
      };

      this.#notifyState();
      ws.send(JSON.stringify(message));
    });
  }

  #clearInFlight(): void {
    if (this.#inFlightWaiter !== undefined) {
      clearTimeout(this.#inFlightWaiter.timer);
      this.#inFlightWaiter = undefined;
    }
    this.#currentInFlight = Math.max(0, this.#currentInFlight - 1);
  }

  #failInFlight(
    type: "disconnected" | "timeout",
    message: string,
  ): void {
    const waiter = this.#inFlightWaiter;
    if (waiter !== undefined) {
      this.#clearInFlight();
      waiter.onReject({ type, message });
    }
  }

  #flushQueue(result: boolean): void {
    while (this.#queue.length > 0) {
      const job = this.#queue.shift();
      job?.resolve(result);
    }
  }

  #scheduleReconnect(): void {
    if (this.#stopped || this.#reconnectTimer !== undefined) {
      return;
    }
    this.#state = "reconnecting";
    const attempt = this.#reconnectAttempts;
    this.#reconnectAttempts += 1;
    const delayMs = Math.min(
      this.#reconnectMaxDelayMs,
      this.#reconnectBaseDelayMs * Math.pow(2, Math.min(attempt, 4)),
    );
    this.#notifyState();

    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = undefined;
      void this.#connectAndSync("reconnect_reconciliation");
    }, delayMs);
    if (
      typeof this.#reconnectTimer === "object" &&
      this.#reconnectTimer !== null &&
      typeof this.#reconnectTimer.unref === "function"
    ) {
      this.#reconnectTimer.unref();
    }
  }

  #notifyState(): void {
    this.#options.onStateChange?.(this.getMetrics());
  }
}
