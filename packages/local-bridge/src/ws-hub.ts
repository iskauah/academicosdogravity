import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import {
  BridgeStatusSchema,
  HandshakeResponseSchema,
  PROTOCOL_VERSION,
  ProtocolVersionSchema,
  SUPPORTED_PROTOCOL_VERSIONS,
  evaluateHandshakeRequest,
  isProtocolVersionCompatible,
  safeParseProtocolMessage,
  type ClientKind,
  type HandshakeResponse,
  type ProtocolCapability,
  type ProtocolError,
  type ProtocolMessage,
  type VaultId,
} from "@academic-os/contracts";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import type { BridgeSecurityGuard } from "./auth.js";
import { createProtocolError } from "./errors.js";
import type { BridgeLogger } from "./logger.js";
import type { VaultStateStore } from "./state-store.js";
import {
  BRIDGE_CAPABILITIES,
  BRIDGE_SERVER_VERSION,
  type BridgePrincipalRole,
  type BridgeStatusFactory,
} from "./types.js";

const ALLOWED_WS_PATHS = new Set(["/", "/ws"]);
const WS_POLICY_VIOLATION_CLOSE = 1008;
const WS_GOING_AWAY_CLOSE = 1001;

interface ClientSession {
  readonly sessionId: string;
  readonly ws: WebSocket;
  readonly authenticatedRole: BridgePrincipalRole;
  readonly observedOrigin: string | null;
  isAlive: boolean;
  handshaked: boolean;
  clientKind: ClientKind | undefined;
  capabilities: readonly ProtocolCapability[];
}

export interface WsHubDependencies {
  readonly securityGuard: BridgeSecurityGuard;
  readonly stateStore: VaultStateStore;
  readonly logger: BridgeLogger;
  readonly getBoundPort: () => number;
  readonly getBridgeStatus: BridgeStatusFactory;
  readonly maxPayloadBytes: number;
  readonly heartbeatIntervalMs: number;
  readonly now: () => number;
}

function writeUpgradeRejection(
  socket: Duplex,
  statusCode: number,
  reasonPhrase: string,
  error: ProtocolError,
): void {
  const body = JSON.stringify(error);
  const response = [
    `HTTP/1.1 ${statusCode} ${reasonPhrase}`,
    "Content-Type: application/json; charset=utf-8",
    "Cache-Control: no-store",
    "Connection: close",
    `Content-Length: ${Buffer.byteLength(body, "utf8")}`,
    "",
    body,
  ].join("\r\n");

  if (!socket.destroyed) {
    socket.write(response);
    socket.destroy();
  }
}

function rawDataToUtf8(data: RawData): string {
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

function safeJsonSend(ws: WebSocket, payload: unknown): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

export function isClientKindAllowedForRole(
  role: BridgePrincipalRole,
  clientKind: ClientKind,
): boolean {
  if (clientKind === "local-bridge") {
    return false;
  }
  if (role === "producer") {
    return clientKind === "obsidian-plugin";
  }
  return clientKind === "desktop-app" || clientKind === "web-app";
}

export function isAuthorizedProducerSession(
  authenticatedRole: BridgePrincipalRole,
  clientKind: ClientKind | undefined,
): boolean {
  return authenticatedRole === "producer" && clientKind === "obsidian-plugin";
}

export class BridgeWsHub {
  readonly #deps: WsHubDependencies;
  readonly #wss: WebSocketServer;
  readonly #sessions = new Map<string, ClientSession>();
  #heartbeatTimer: ReturnType<typeof setInterval> | undefined;

  constructor(deps: WsHubDependencies) {
    this.#deps = deps;
    this.#wss = new WebSocketServer({
      noServer: true,
      maxPayload: deps.maxPayloadBytes,
    });
  }

  startHeartbeat(): void {
    if (
      this.#deps.heartbeatIntervalMs <= 0 ||
      this.#heartbeatTimer !== undefined
    ) {
      return;
    }

    this.#heartbeatTimer = setInterval(() => {
      for (const session of this.#sessions.values()) {
        if (!session.isAlive) {
          this.#deps.logger.warn(
            "ws.heartbeat_timeout",
            "Terminating unresponsive WebSocket client after missed heartbeat",
            {
              sessionId: session.sessionId,
              authenticatedRole: session.authenticatedRole,
              clientKind: session.clientKind ?? "unhandshaked",
            },
          );
          session.ws.terminate();
          continue;
        }
        session.isAlive = false;
        if (session.ws.readyState === WebSocket.OPEN) {
          session.ws.ping();
        }
      }
    }, this.#deps.heartbeatIntervalMs);
    this.#heartbeatTimer.unref();
  }

  hasConnectedPlugin(vaultId?: VaultId): boolean {
    if (vaultId !== undefined) {
      const activeProducerSessionId =
        this.#deps.stateStore.getActiveProducerSessionId(vaultId);
      if (activeProducerSessionId === undefined) {
        return false;
      }
      const session = this.#sessions.get(activeProducerSessionId);
      return (
        session !== undefined &&
        session.handshaked &&
        isAuthorizedProducerSession(
          session.authenticatedRole,
          session.clientKind,
        ) &&
        session.ws.readyState === WebSocket.OPEN
      );
    }

    for (const session of this.#sessions.values()) {
      if (
        session.handshaked &&
        isAuthorizedProducerSession(
          session.authenticatedRole,
          session.clientKind,
        ) &&
        session.ws.readyState === WebSocket.OPEN
      ) {
        return true;
      }
    }
    return false;
  }

  getActiveConnectionCount(): number {
    return this.#sessions.size;
  }

  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    let pathname = "/";
    try {
      pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    } catch {
      writeUpgradeRejection(
        socket,
        400,
        "Bad Request",
        createProtocolError("INVALID_MESSAGE", "Malformed WebSocket upgrade URL"),
      );
      return;
    }

    if (!ALLOWED_WS_PATHS.has(pathname)) {
      writeUpgradeRejection(
        socket,
        404,
        "Not Found",
        createProtocolError(
          "RESOURCE_NOT_FOUND",
          `WebSocket path "${pathname}" does not exist`,
        ),
      );
      return;
    }

    const security = this.#deps.securityGuard.verifyRequest(
      req,
      this.#deps.getBoundPort(),
    );

    if (!security.ok) {
      this.#deps.stateStore.recordRejection(
        security.error.code,
        security.error.message,
      );
      this.#deps.logger.warn(
        "ws.upgrade_rejected",
        security.error.message,
        {
          httpStatus: security.httpStatus,
          pathname,
        },
      );
      const reasonPhrase =
        security.httpStatus === 401
          ? "Unauthorized"
          : security.httpStatus === 403
            ? "Forbidden"
            : "Bad Request";
      writeUpgradeRejection(
        socket,
        security.httpStatus,
        reasonPhrase,
        security.error,
      );
      return;
    }

    const authenticatedRole = security.role;
    const observedOrigin =
      typeof req.headers.origin === "string"
        ? req.headers.origin.trim()
        : null;
    this.#wss.handleUpgrade(req, socket, head, (ws: WebSocket) => {
      this.#registerConnection(ws, authenticatedRole, observedOrigin);
    });
  }

  async closeAll(): Promise<void> {
    if (this.#heartbeatTimer !== undefined) {
      clearInterval(this.#heartbeatTimer);
      this.#heartbeatTimer = undefined;
    }

    for (const session of this.#sessions.values()) {
      if (
        session.ws.readyState === WebSocket.OPEN ||
        session.ws.readyState === WebSocket.CONNECTING
      ) {
        session.ws.close(WS_GOING_AWAY_CLOSE, "Bridge shutting down");
      }
    }
    this.#sessions.clear();

    await new Promise<void>((resolve) => {
      this.#wss.close(() => resolve());
    });
  }

  #registerConnection(
    ws: WebSocket,
    authenticatedRole: BridgePrincipalRole,
    observedOrigin: string | null,
  ): void {
    const session: ClientSession = {
      sessionId: randomUUID(),
      ws,
      authenticatedRole,
      observedOrigin,
      isAlive: true,
      handshaked: false,
      clientKind: undefined,
      capabilities: [],
    };

    this.#sessions.set(session.sessionId, session);
    this.#deps.logger.info("ws.connected", "Authenticated WebSocket connected", {
      sessionId: session.sessionId,
      authenticatedRole: session.authenticatedRole,
      origin: session.observedOrigin,
    });

    ws.on("pong", () => {
      session.isAlive = true;
    });

    ws.on("message", (data: RawData) => {
      session.isAlive = true;
      this.#handleMessage(session, data);
    });

    ws.on("close", () => {
      const wasProducer =
        session.handshaked &&
        isAuthorizedProducerSession(
          session.authenticatedRole,
          session.clientKind,
        );
      this.#sessions.delete(session.sessionId);

      if (wasProducer) {
        const affectedVaultIds = this.#deps.stateStore.markSessionDisconnected(
          session.sessionId,
        );
        this.#deps.logger.warn(
          "ws.plugin_disconnected",
          "Obsidian plugin disconnected; active vault sessions revoked and require reconciliation on reconnect",
          {
            sessionId: session.sessionId,
            affectedVaultCount: affectedVaultIds.length,
          },
        );
        if (affectedVaultIds.length === 0) {
          this.#broadcastStatus();
        } else {
          for (const vaultId of affectedVaultIds) {
            this.#broadcastStatus(undefined, vaultId);
          }
        }
      } else {
        this.#deps.logger.info("ws.disconnected", "WebSocket client closed", {
          sessionId: session.sessionId,
          authenticatedRole: session.authenticatedRole,
        });
      }
    });

    ws.on("error", () => {
      this.#deps.logger.warn("ws.socket_error", "WebSocket transport error", {
        sessionId: session.sessionId,
        authenticatedRole: session.authenticatedRole,
      });
    });
  }

  #handleMessage(session: ClientSession, rawData: RawData): void {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawDataToUtf8(rawData));
    } catch {
      const error = createProtocolError(
        "INVALID_MESSAGE",
        "WebSocket frame payload must be valid JSON",
      );
      this.#deps.stateStore.recordRejection(error.code, error.message);
      safeJsonSend(session.ws, error);
      return;
    }

    if (!session.handshaked) {
      this.#handleHandshake(session, parsedJson);
      return;
    }

    // Explicit version check before full schema parse so incompatible versions get accurate code.
    if (
      parsedJson !== null &&
      typeof parsedJson === "object" &&
      "protocolVersion" in parsedJson
    ) {
      const rawVersion = (parsedJson as { protocolVersion?: unknown })
        .protocolVersion;
      const semver = ProtocolVersionSchema.safeParse(rawVersion);
      if (semver.success && !isProtocolVersionCompatible(semver.data)) {
        const error = createProtocolError(
          "PROTOCOL_VERSION_INCOMPATIBLE",
          `Protocol version "${semver.data}" is not supported by this Local Bridge`,
          {
            details: {
              requestedVersion: semver.data,
              supportedVersions: [...SUPPORTED_PROTOCOL_VERSIONS],
            },
          },
        );
        this.#deps.stateStore.recordRejection(error.code, error.message);
        safeJsonSend(session.ws, error);
        return;
      }
    }

    const parsedMessage = safeParseProtocolMessage(parsedJson);
    if (!parsedMessage.success) {
      const error = createProtocolError(
        "INVALID_MESSAGE",
        "WebSocket message failed protocol v1.0.0 validation",
        {
          details: {
            issueCount: parsedMessage.error.issues.length,
            firstPath: parsedMessage.error.issues[0]?.path.join(".") || "root",
          },
        },
      );
      this.#deps.stateStore.recordRejection(error.code, error.message);
      safeJsonSend(session.ws, error);
      return;
    }

    this.#dispatchValidatedMessage(session, parsedMessage.data);
  }

  #handleHandshake(session: ClientSession, rawPayload: unknown): void {
    const evaluation = evaluateHandshakeRequest(rawPayload);
    const nowIso = new Date(this.#deps.now()).toISOString();

    if (!evaluation.compatible) {
      const error =
        evaluation.reason === "incompatible_version"
          ? createProtocolError(
              "PROTOCOL_VERSION_INCOMPATIBLE",
              `Requested protocol version "${evaluation.requestedVersion}" is not supported`,
              {
                details: {
                  requestedVersion: evaluation.requestedVersion,
                  supportedVersions: [...evaluation.supportedVersions],
                },
              },
            )
          : createProtocolError(
              "INVALID_MESSAGE",
              "Initial WebSocket message must be a valid handshake.request",
            );

      this.#deps.stateStore.recordRejection(error.code, error.message);

      const response: HandshakeResponse = HandshakeResponseSchema.parse({
        type: "handshake.response",
        status: "rejected",
        protocolVersion: PROTOCOL_VERSION,
        messageId: randomUUID(),
        timestamp: nowIso,
        supportedProtocolVersions: [...SUPPORTED_PROTOCOL_VERSIONS],
        error,
      });

      safeJsonSend(session.ws, response);
      session.ws.close(WS_POLICY_VIOLATION_CLOSE, error.code);
      return;
    }

    const req = evaluation.request;

    // Enforce server-derived role <-> declared clientKind correspondence.
    if (!isClientKindAllowedForRole(session.authenticatedRole, req.clientKind)) {
      const error = createProtocolError(
        "UNAUTHORIZED",
        `Authenticated role "${session.authenticatedRole}" is not authorized to handshake as clientKind "${req.clientKind}"`,
        {
          requestId: req.messageId,
          details: {
            authenticatedRole: session.authenticatedRole,
            clientKind: req.clientKind,
          },
        },
      );

      this.#deps.stateStore.recordRejection(error.code, error.message);
      this.#deps.logger.warn("ws.handshake_role_rejected", error.message, {
        sessionId: session.sessionId,
        authenticatedRole: session.authenticatedRole,
        clientKind: req.clientKind,
      });

      const rejected: HandshakeResponse = HandshakeResponseSchema.parse({
        type: "handshake.response",
        status: "rejected",
        protocolVersion: PROTOCOL_VERSION,
        messageId: randomUUID(),
        ...(req.operationId !== undefined
          ? { operationId: req.operationId }
          : {}),
        timestamp: nowIso,
        supportedProtocolVersions: [...SUPPORTED_PROTOCOL_VERSIONS],
        error,
      });

      safeJsonSend(session.ws, rejected);
      session.ws.close(WS_POLICY_VIOLATION_CLOSE, error.code);
      return;
    }

    const bridgeCapSet = new Set<ProtocolCapability>(BRIDGE_CAPABILITIES);
    const negotiatedCapabilities = req.capabilities.filter((cap) =>
      bridgeCapSet.has(cap),
    );

    session.handshaked = true;
    session.clientKind = req.clientKind;
    session.capabilities = negotiatedCapabilities;

    const accepted: HandshakeResponse = HandshakeResponseSchema.parse({
      type: "handshake.response",
      status: "accepted",
      protocolVersion: PROTOCOL_VERSION,
      messageId: randomUUID(),
      ...(req.operationId !== undefined
        ? { operationId: req.operationId }
        : {}),
      timestamp: nowIso,
      negotiatedProtocolVersion: PROTOCOL_VERSION,
      serverKind: "local-bridge",
      serverVersion: BRIDGE_SERVER_VERSION,
      capabilities: negotiatedCapabilities,
    });

    safeJsonSend(session.ws, accepted);
    this.#deps.logger.info("ws.handshake_accepted", "Client handshake accepted", {
      sessionId: session.sessionId,
      authenticatedRole: session.authenticatedRole,
      clientKind: req.clientKind,
      clientVersion: req.clientVersion,
      origin: session.observedOrigin,
    });

    if (
      isAuthorizedProducerSession(
        session.authenticatedRole,
        session.clientKind,
      )
    ) {
      this.#broadcastStatus(session.sessionId);
    }
  }

  #dispatchValidatedMessage(
    session: ClientSession,
    message: ProtocolMessage,
  ): void {
    if (message.type === "vault.snapshot") {
      if (
        !isAuthorizedProducerSession(
          session.authenticatedRole,
          session.clientKind,
        )
      ) {
        const error = createProtocolError(
          "UNAUTHORIZED",
          `Session with role "${session.authenticatedRole}" and clientKind "${session.clientKind ?? "unknown"}" is read-only and not authorized to submit vault snapshots`,
          {
            requestId: message.messageId,
            details: {
              authenticatedRole: session.authenticatedRole,
              clientKind: session.clientKind ?? "unknown",
              messageType: message.type,
              vaultId: message.vault.vaultId,
            },
          },
        );
        this.#deps.stateStore.recordRejection(
          error.code,
          error.message,
          message.vault.vaultId,
        );
        this.#deps.logger.warn("ws.authorization_rejected", error.message, {
          sessionId: session.sessionId,
          authenticatedRole: session.authenticatedRole,
          clientKind: session.clientKind ?? "unknown",
          messageType: message.type,
        });
        safeJsonSend(session.ws, error);
        return;
      }

      const vaultId = message.vault.vaultId;
      const outcome = this.#deps.stateStore.applySnapshot(
        message,
        session.sessionId,
      );
      if (!outcome.accepted && outcome.error !== undefined) {
        safeJsonSend(session.ws, outcome.error);
        return;
      }

      if (outcome.revokedSessionId !== undefined) {
        this.#deps.logger.warn(
          "ws.producer_session_revoked",
          "Previous producer session revoked for vault after takeover",
          {
            vaultId,
            revokedSessionId: outcome.revokedSessionId,
            newSessionId: session.sessionId,
          },
        );
      }

      const status = BridgeStatusSchema.parse(
        this.#deps.getBridgeStatus(vaultId),
      );
      safeJsonSend(session.ws, status);
      if (!outcome.duplicate) {
        this.#broadcastStatus(session.sessionId, vaultId);
      }
      return;
    }

    if (
      message.type === "note.upserted" ||
      message.type === "note.deleted" ||
      message.type === "note.renamed"
    ) {
      if (
        !isAuthorizedProducerSession(
          session.authenticatedRole,
          session.clientKind,
        )
      ) {
        const error = createProtocolError(
          "UNAUTHORIZED",
          `Session with role "${session.authenticatedRole}" and clientKind "${session.clientKind ?? "unknown"}" is read-only and not authorized to submit incremental vault events`,
          {
            requestId: message.messageId,
            details: {
              authenticatedRole: session.authenticatedRole,
              clientKind: session.clientKind ?? "unknown",
              messageType: message.type,
              vaultId: message.vaultId,
            },
          },
        );
        this.#deps.stateStore.recordRejection(
          error.code,
          error.message,
          message.vaultId,
        );
        this.#deps.logger.warn("ws.authorization_rejected", error.message, {
          sessionId: session.sessionId,
          authenticatedRole: session.authenticatedRole,
          clientKind: session.clientKind ?? "unknown",
          messageType: message.type,
        });
        safeJsonSend(session.ws, error);
        return;
      }

      const vaultId = message.vaultId;
      const outcome = this.#deps.stateStore.applyIncrementalEvent(
        message,
        session.sessionId,
      );
      if (!outcome.accepted && outcome.error !== undefined) {
        safeJsonSend(session.ws, outcome.error);
        if (outcome.reconciliationRequired) {
          this.#broadcastStatus(session.sessionId, vaultId);
        }
        return;
      }

      const status = BridgeStatusSchema.parse(
        this.#deps.getBridgeStatus(vaultId),
      );
      safeJsonSend(session.ws, status);

      if (!outcome.duplicate) {
        this.#broadcastEventToSubscribers(message, session.sessionId);
        this.#broadcastStatus(session.sessionId, vaultId);
      }
      return;
    }

    const error = createProtocolError(
      "INVALID_MESSAGE",
      `Unexpected message type "${message.type}" received on an active client session`,
      { requestId: message.messageId },
    );
    this.#deps.stateStore.recordRejection(error.code, error.message);
    safeJsonSend(session.ws, error);
  }

  #broadcastStatus(excludeSessionId?: string, vaultId?: VaultId): void {
    const status = BridgeStatusSchema.parse(
      this.#deps.getBridgeStatus(vaultId),
    );
    for (const session of this.#sessions.values()) {
      if (
        session.handshaked &&
        session.sessionId !== excludeSessionId &&
        session.ws.readyState === WebSocket.OPEN
      ) {
        safeJsonSend(session.ws, status);
      }
    }
  }

  #broadcastEventToSubscribers(
    event: ProtocolMessage,
    senderSessionId: string,
  ): void {
    for (const session of this.#sessions.values()) {
      if (
        session.handshaked &&
        session.sessionId !== senderSessionId &&
        session.capabilities.includes("vault.events.stream") &&
        session.ws.readyState === WebSocket.OPEN
      ) {
        safeJsonSend(session.ws, event);
      }
    }
  }
}
