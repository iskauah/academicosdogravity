import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  BridgeStatusSchema,
  PROTOCOL_VERSION,
  type BridgeState,
  type BridgeStatus,
  type VaultId,
  type VaultSnapshot,
} from "@academic-os/contracts";
import {
  BridgeSecurityGuard,
  assertLocalOnlyHost,
  generateBridgeToken,
  timingSafeTokenEquals,
  validateProvidedToken,
} from "./auth.js";
import { createBridgeHttpHandler } from "./http-router.js";
import { BridgeLogger } from "./logger.js";
import {
  PRODUCER_SESSION_SCHEMA_VERSION,
  ProducerSessionStore,
} from "./producer-session-store.js";
import { VaultStateStore } from "./state-store.js";
import {
  DEFAULT_BRIDGE_HOST,
  DEFAULT_BRIDGE_PORT,
  DEFAULT_CONSUMER_ALLOWED_ORIGINS,
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  DEFAULT_MAX_HTTP_BODY_BYTES,
  DEFAULT_MAX_WS_PAYLOAD_BYTES,
  DEFAULT_PRODUCER_ALLOWED_ORIGINS,
  type BridgeAddress,
  type BridgeServerOptions,
  type VaultDiagnosticsPayload,
} from "./types.js";
import { BridgeWsHub } from "./ws-hub.js";

function isAddrInUseError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "EADDRINUSE"
  );
}

export class LocalBridgeServer {
  readonly #host: typeof DEFAULT_BRIDGE_HOST;
  readonly #preferredPort: number;
  readonly #allowDynamicPortFallback: boolean;
  readonly #bridgeSessionId: string;
  readonly #producerToken: string;
  readonly #consumerToken: string;
  readonly #producerSessionStore: ProducerSessionStore | undefined;
  readonly #securityGuard: BridgeSecurityGuard;
  readonly #logger: BridgeLogger;
  readonly #stateStore: VaultStateStore;
  readonly #wsHub: BridgeWsHub;
  readonly #httpServer: Server;
  readonly #now: () => number;

  #lifecycleState: "starting" | "running" | "stopping" | "stopped" = "stopped";
  #startedAtMs: number | undefined;
  #address: BridgeAddress | undefined;

  constructor(options: BridgeServerOptions = {}) {
    this.#host = assertLocalOnlyHost(options.host ?? DEFAULT_BRIDGE_HOST);
    this.#preferredPort = options.port ?? DEFAULT_BRIDGE_PORT;
    if (
      !Number.isInteger(this.#preferredPort) ||
      this.#preferredPort < 0 ||
      this.#preferredPort > 65535
    ) {
      throw new Error(
        `Invalid bridge port "${String(options.port)}"; expected integer in 0..65535`,
      );
    }

    this.#allowDynamicPortFallback =
      options.allowDynamicPortFallback ?? this.#preferredPort !== 0;
    this.#bridgeSessionId = randomUUID();

    this.#producerToken =
      options.producerToken !== undefined
        ? validateProvidedToken(options.producerToken, "Producer auth token")
        : generateBridgeToken();

    let generatedConsumer =
      options.consumerToken !== undefined
        ? validateProvidedToken(options.consumerToken, "Consumer auth token")
        : generateBridgeToken();

    if (
      options.consumerToken === undefined &&
      timingSafeTokenEquals(this.#producerToken, generatedConsumer)
    ) {
      generatedConsumer = generateBridgeToken();
    }
    this.#consumerToken = generatedConsumer;

    this.#now = options.now ?? (() => Date.now());
    this.#securityGuard = new BridgeSecurityGuard({
      producerToken: this.#producerToken,
      consumerToken: this.#consumerToken,
      producerAllowedOrigins:
        options.producerAllowedOrigins ?? DEFAULT_PRODUCER_ALLOWED_ORIGINS,
      consumerAllowedOrigins:
        options.consumerAllowedOrigins ?? DEFAULT_CONSUMER_ALLOWED_ORIGINS,
    });
    this.#logger = new BridgeLogger(
      [this.#producerToken, this.#consumerToken],
      options.logSink,
      this.#now,
    );
    this.#producerSessionStore =
      options.producerSessionFilePath === false
        ? undefined
        : new ProducerSessionStore({
            ...(typeof options.producerSessionFilePath === "string"
              ? { filePath: options.producerSessionFilePath }
              : {}),
            ...(options.sessionAclProvider !== undefined
              ? { aclProvider: options.sessionAclProvider }
              : {}),
          });
    this.#stateStore = new VaultStateStore({
      ...(options.referenceDate !== undefined
        ? { referenceDate: options.referenceDate }
        : {}),
      now: this.#now,
    });

    const maxHttpBodyBytes =
      options.maxHttpBodyBytes ?? DEFAULT_MAX_HTTP_BODY_BYTES;
    const maxWsPayloadBytes =
      options.maxWsPayloadBytes ?? DEFAULT_MAX_WS_PAYLOAD_BYTES;
    const heartbeatIntervalMs =
      options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;

    const getBoundPort = (): number => this.#address?.port ?? this.#preferredPort;
    const getBridgeStatus = (vaultId?: VaultId): BridgeStatus =>
      this.getStatus(vaultId);

    this.#wsHub = new BridgeWsHub({
      securityGuard: this.#securityGuard,
      stateStore: this.#stateStore,
      logger: this.#logger,
      getBoundPort,
      getBridgeStatus,
      maxPayloadBytes: maxWsPayloadBytes,
      heartbeatIntervalMs,
      now: this.#now,
    });

    const httpHandler = createBridgeHttpHandler({
      securityGuard: this.#securityGuard,
      stateStore: this.#stateStore,
      logger: this.#logger,
      getBoundPort,
      getBridgeStatus,
      maxBodyBytes: maxHttpBodyBytes,
    });

    this.#httpServer = createServer(httpHandler);
    this.#httpServer.headersTimeout = 10_000;
    this.#httpServer.requestTimeout = 30_000;

    this.#httpServer.on("upgrade", (req, socket, head) => {
      this.#wsHub.handleUpgrade(req, socket, head);
    });
  }

  /**
   * Returns the exclusive runtime producer token for trusted Obsidian plugin bootstrap.
   * Never logged, never returned in HTTP/WebSocket responses, and never exposed to consumers.
   */
  getProducerToken(): string {
    return this.#producerToken;
  }

  /**
   * Returns the read-only consumer token for trusted desktop/web read bootstrap.
   * Never logged or returned in HTTP/WebSocket responses; cannot grant producer privileges.
   */
  getConsumerToken(): string {
    return this.#consumerToken;
  }

  getBridgeSessionId(): string {
    return this.#bridgeSessionId;
  }

  getProducerSessionFilePath(): string | undefined {
    return this.#producerSessionStore?.getFilePath();
  }

  getAddress(): BridgeAddress | undefined {
    return this.#address;
  }

  isRunning(): boolean {
    return this.#lifecycleState === "running";
  }

  getState(vaultId?: VaultId): BridgeState {
    if (this.#lifecycleState === "starting") {
      return "starting";
    }
    if (
      this.#lifecycleState === "stopping" ||
      this.#lifecycleState === "stopped"
    ) {
      return "stopping";
    }
    if (vaultId !== undefined) {
      return this.#stateStore.isVaultDegraded(vaultId) ? "degraded" : "ready";
    }
    if (this.#stateStore.hasAnyDegradedVault()) {
      return "degraded";
    }
    return "ready";
  }

  getStatus(vaultId?: VaultId): BridgeStatus {
    const syncMeta = this.#stateStore.getSyncMeta(vaultId);
    const uptimeMs =
      this.#startedAtMs !== undefined
        ? Math.max(0, this.#now() - this.#startedAtMs)
        : 0;

    return BridgeStatusSchema.parse({
      type: "bridge.status",
      protocolVersion: PROTOCOL_VERSION,
      messageId: randomUUID(),
      timestamp: new Date(this.#now()).toISOString(),
      state: this.getState(vaultId),
      pluginConnected: this.#wsHub.hasConnectedPlugin(
        syncMeta.activeVaultId ?? undefined,
      ),
      activeVaultId: syncMeta.activeVaultId,
      lastSnapshotId: syncMeta.lastSnapshotId,
      lastSequence: syncMeta.lastSequence,
      uptimeMs,
    });
  }

  getSnapshot(vaultId?: VaultId): VaultSnapshot | undefined {
    return this.#stateStore.getSnapshot(vaultId);
  }

  getDiagnostics(vaultId?: VaultId): VaultDiagnosticsPayload {
    return this.#stateStore.getDiagnostics(vaultId);
  }

  getActiveConnectionCount(): number {
    return this.#wsHub.getActiveConnectionCount();
  }

  async start(): Promise<BridgeAddress> {
    if (this.#lifecycleState === "running" && this.#address !== undefined) {
      return this.#address;
    }

    this.#lifecycleState = "starting";

    try {
      await this.#listenOnPort(this.#preferredPort);
    } catch (error) {
      if (
        isAddrInUseError(error) &&
        this.#allowDynamicPortFallback &&
        this.#preferredPort !== 0
      ) {
        this.#logger.warn(
          "bridge.port_fallback",
          `Preferred port ${this.#preferredPort} is in use; falling back to dynamic port on 127.0.0.1`,
          { preferredPort: this.#preferredPort },
        );
        await this.#listenOnPort(0);
      } else {
        this.#lifecycleState = "stopped";
        throw error;
      }
    }

    const rawAddress = this.#httpServer.address();
    if (rawAddress === null || typeof rawAddress === "string") {
      this.#lifecycleState = "stopped";
      throw new Error("Failed to resolve bound TCP address for Local Bridge");
    }

    const addr = rawAddress as AddressInfo;
    if (addr.address !== DEFAULT_BRIDGE_HOST) {
      await this.stop();
      throw new Error(
        `Safety violation: Local Bridge bound to "${addr.address}" instead of "${DEFAULT_BRIDGE_HOST}"`,
      );
    }

    this.#address = {
      host: DEFAULT_BRIDGE_HOST,
      port: addr.port,
      httpUrl: `http://${DEFAULT_BRIDGE_HOST}:${addr.port}`,
      wsUrl: `ws://${DEFAULT_BRIDGE_HOST}:${addr.port}/ws`,
    };
    this.#startedAtMs = this.#now();

    if (this.#producerSessionStore !== undefined) {
      try {
        const aclResult = this.#producerSessionStore.writeAtomically({
          version: PRODUCER_SESSION_SCHEMA_VERSION,
          sessionId: this.#bridgeSessionId,
          pid: process.pid,
          host: this.#address.host,
          port: this.#address.port,
          wsUrl: this.#address.wsUrl,
          httpUrl: this.#address.httpUrl,
          protocolVersion: PROTOCOL_VERSION,
          producerToken: this.#producerToken,
          createdAt: new Date(this.#startedAtMs).toISOString(),
        });
        this.#logger.info(
          "bridge.session_file_published",
          "Published ACL-protected producer session file",
          {
            bridgeSessionId: this.#bridgeSessionId,
            filePath: this.#producerSessionStore.getFilePath(),
            principal: aclResult.principal ?? "unknown",
          },
        );
      } catch (error) {
        const reason =
          error instanceof Error ? error.message : "Unknown session ACL error";
        this.#logger.error(
          "bridge.session_file_acl_failed",
          `Refusing to expose producer credential: ${reason}`,
          {
            bridgeSessionId: this.#bridgeSessionId,
            filePath: this.#producerSessionStore.getFilePath(),
          },
        );
        await this.stop();
        throw error;
      }
    }

    this.#lifecycleState = "running";
    this.#wsHub.startHeartbeat();

    this.#logger.info("bridge.started", "Local Bridge listening on loopback", {
      host: this.#address.host,
      port: this.#address.port,
    });

    return this.#address;
  }

  async stop(): Promise<void> {
    if (this.#lifecycleState === "stopped") {
      return;
    }

    this.#lifecycleState = "stopping";
    await this.#wsHub.closeAll();

    if (this.#httpServer.listening) {
      await new Promise<void>((resolve, reject) => {
        this.#httpServer.close((err) => {
          if (err) {
            reject(err);
          } else {
            resolve();
          }
        });
        this.#httpServer.closeAllConnections();
      });
    }

    if (this.#producerSessionStore !== undefined) {
      const cleanupOutcome = this.#producerSessionStore.removeIfOwned(
        this.#bridgeSessionId,
        this.#producerToken,
      );
      this.#logger.info(
        "bridge.session_file_cleanup",
        `Producer session file shutdown cleanup result: ${cleanupOutcome}`,
        {
          bridgeSessionId: this.#bridgeSessionId,
          outcome: cleanupOutcome,
        },
      );
    }

    this.#lifecycleState = "stopped";
    this.#address = undefined;
    this.#logger.info("bridge.stopped", "Local Bridge stopped cleanly");
  }

  #listenOnPort(port: number): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const onError = (err: Error): void => {
        this.#httpServer.off("listening", onListening);
        reject(err);
      };
      const onListening = (): void => {
        this.#httpServer.off("error", onError);
        resolve();
      };

      this.#httpServer.once("error", onError);
      this.#httpServer.once("listening", onListening);
      this.#httpServer.listen(port, this.#host);
    });
  }
}

export function createLocalBridgeServer(
  options?: BridgeServerOptions,
): LocalBridgeServer {
  return new LocalBridgeServer(options);
}
