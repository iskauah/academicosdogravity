import type {
  BridgeState,
  BridgeStatus,
  IsoDate,
  MessageId,
  ProtocolCapability,
  ProtocolError,
  VaultId,
  VaultSnapshot,
} from "@academic-os/contracts";
import type {
  CourseWeightSummary,
  DomainDiagnostic,
} from "@academic-os/domain";

export interface WindowsIdentityInfo {
  readonly accountName: string;
  readonly sid: string;
}

export interface AclAceEntry {
  readonly principal: string;
  readonly permissions: string;
  readonly inherited: boolean;
}

export interface AclVerificationResult {
  readonly ok: boolean;
  readonly reason?: string;
  readonly principal?: string;
  readonly entries: readonly AclAceEntry[];
  readonly unauthorizedPrincipals: readonly string[];
  readonly hasInheritedEntries: boolean;
}

export interface SessionAclProvider {
  readonly getCurrentIdentity: () => WindowsIdentityInfo;
  readonly restrictPath: (
    targetPath: string,
    kind: "directory" | "file",
    identity: WindowsIdentityInfo,
  ) => void;
  readonly verifyPath: (
    targetPath: string,
    kind: "directory" | "file",
    identity: WindowsIdentityInfo,
  ) => AclVerificationResult;
}

export const DEFAULT_BRIDGE_HOST = "127.0.0.1" as const;
export const DEFAULT_BRIDGE_PORT = 47821 as const;
export const DEFAULT_MAX_HTTP_BODY_BYTES = 1_048_576 as const;
export const DEFAULT_MAX_WS_PAYLOAD_BYTES = 4_194_304 as const;
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000 as const;
export const DEFAULT_PRODUCER_ALLOWED_ORIGINS = ["app://obsidian.md"] as const;
export const DEFAULT_CONSUMER_ALLOWED_ORIGINS: readonly string[] = [];
export const DEFAULT_ALLOWED_ORIGINS = DEFAULT_PRODUCER_ALLOWED_ORIGINS;
export const BRIDGE_SERVER_VERSION = "0.0.1" as const;

export type BridgePrincipalRole = "producer" | "consumer";

export const BRIDGE_CAPABILITIES: readonly ProtocolCapability[] = [
  "vault.snapshot.read",
  "vault.events.stream",
  "bridge.status.read",
];

export type BridgeLogLevel = "info" | "warn" | "error";

export interface BridgeLogEntry {
  readonly level: BridgeLogLevel;
  readonly event: string;
  readonly message: string;
  readonly timestamp: string;
  readonly context?: Readonly<Record<string, unknown>>;
}

export interface BridgeLogSink {
  write(entry: BridgeLogEntry): void;
}

export interface BridgeServerOptions {
  /** Must be strictly 127.0.0.1; any non-loopback host is rejected. */
  readonly host?: string;
  /** Preferred port (0 requests an OS ephemeral port). */
  readonly port?: number;
  /** Fall back to an ephemeral port on 127.0.0.1 if preferred port is busy (EADDRINUSE). */
  readonly allowDynamicPortFallback?: boolean;
  /** Explicit allowlist of permitted Origin values for producer (Obsidian plugin) connections. Must never contain http/https web origins. */
  readonly producerAllowedOrigins?: readonly string[];
  /** Explicit allowlist of permitted Origin values for read-only consumer connections (desktop/web). */
  readonly consumerAllowedOrigins?: readonly string[];
  /** Optional pre-generated producer token (>= 256-bit entropy). Must differ from consumerToken. */
  readonly producerToken?: string;
  /** Optional pre-generated consumer token (>= 256-bit entropy). Must differ from producerToken. */
  readonly consumerToken?: string;
  /** Maximum HTTP request payload size in bytes. */
  readonly maxHttpBodyBytes?: number;
  /** Maximum WebSocket message payload size in bytes. */
  readonly maxWsPayloadBytes?: number;
  /** Heartbeat ping/pong interval in ms (0 disables automatic timer). */
  readonly heartbeatIntervalMs?: number;
  /** Optional deterministic reference date forwarded to domain mappers on incremental events. */
  readonly referenceDate?: IsoDate;
  /** Optional custom structured log sink (all entries are automatically redacted for both tokens). */
  readonly logSink?: BridgeLogSink;
  /** Optional deterministic clock for uptime/timestamps in tests. */
  readonly now?: () => number;
  /**
   * Path to publish the atomic ACL-protected producer-session.json file.
   * Defaults to %LOCALAPPDATA%\academic-os\producer-session.json.
   * Pass `false` in isolated unit tests that do not test session file delivery.
   */
  readonly producerSessionFilePath?: string | false;
  /** Optional custom ACL provider override for deterministic testing of ACL failure paths. */
  readonly sessionAclProvider?: SessionAclProvider;
}

export interface BridgeAddress {
  readonly host: typeof DEFAULT_BRIDGE_HOST;
  readonly port: number;
  readonly httpUrl: string;
  readonly wsUrl: string;
}

export interface BridgeDiagnosticRecord {
  readonly timestamp: string;
  readonly severity: "info" | "warning" | "error";
  readonly code: string;
  readonly message: string;
  readonly vaultId?: VaultId;
  readonly messageId?: MessageId;
  readonly sequence?: number;
}

export interface VaultDiagnosticsPayload {
  readonly vaultId: VaultId | null;
  readonly knownVaultIds: readonly VaultId[];
  readonly lastSnapshotId: MessageId | null;
  readonly lastSequence: number | null;
  readonly reconciliationRequired: boolean;
  readonly courseWeightSummaries: readonly CourseWeightSummary[];
  readonly domainDiagnostics: readonly DomainDiagnostic[];
  readonly bridgeDiagnostics: readonly BridgeDiagnosticRecord[];
  readonly counters: {
    readonly snapshotsAccepted: number;
    readonly eventsAccepted: number;
    readonly duplicatesIgnored: number;
    readonly messagesRejected: number;
  };
}

export interface HealthResponsePayload {
  readonly status: "ok";
  readonly state: BridgeState;
  readonly protocolVersion: string;
  readonly uptimeMs: number;
  readonly pluginConnected: boolean;
}

export interface SnapshotApplyOutcome {
  readonly accepted: boolean;
  readonly duplicate: boolean;
  readonly reconciled: boolean;
  readonly revokedSessionId?: string;
  readonly snapshot?: VaultSnapshot;
  readonly error?: ProtocolError;
}

export interface EventApplyOutcome {
  readonly accepted: boolean;
  readonly duplicate: boolean;
  readonly reconciliationRequired: boolean;
  readonly error?: ProtocolError;
}

export type BridgeStatusFactory = (vaultId?: VaultId) => BridgeStatus;
