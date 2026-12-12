export { CONTRACT_SCHEMA_VERSION } from "@academic-os/domain";

export {
  BRIDGE_CAPABILITIES,
  BRIDGE_SERVER_VERSION,
  DEFAULT_ALLOWED_ORIGINS,
  DEFAULT_BRIDGE_HOST,
  DEFAULT_BRIDGE_PORT,
  DEFAULT_CONSUMER_ALLOWED_ORIGINS,
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  DEFAULT_MAX_HTTP_BODY_BYTES,
  DEFAULT_MAX_WS_PAYLOAD_BYTES,
  DEFAULT_PRODUCER_ALLOWED_ORIGINS,
  type BridgeAddress,
  type BridgeDiagnosticRecord,
  type BridgeLogEntry,
  type BridgeLogLevel,
  type BridgeLogSink,
  type BridgePrincipalRole,
  type BridgeServerOptions,
  type BridgeStatusFactory,
  type EventApplyOutcome,
  type HealthResponsePayload,
  type SnapshotApplyOutcome,
  type VaultDiagnosticsPayload,
} from "./types.js";

export {
  BridgeSecurityGuard,
  assertLocalOnlyHost,
  extractBearerToken,
  generateBridgeToken,
  timingSafeTokenEquals,
  validateProvidedToken,
  type BridgeSecurityGuardConfig,
  type RequestSecurityCheck,
} from "./auth.js";

export { createProtocolError } from "./errors.js";
export { BridgeLogger } from "./logger.js";
export { VaultStateStore } from "./state-store.js";
export {
  HTTP_ENDPOINT_ALLOWED_ROLES,
  createBridgeHttpHandler,
  type HttpRouterDependencies,
} from "./http-router.js";
export {
  BridgeWsHub,
  isAuthorizedProducerSession,
  isClientKindAllowedForRole,
  type WsHubDependencies,
} from "./ws-hub.js";
export {
  DEFAULT_PRODUCER_SESSION_FILENAME,
  DEFAULT_SESSION_DIR_NAME,
  PRODUCER_SESSION_SCHEMA_VERSION,
  ProducerSessionStore,
  createWindowsNtfsAclProvider,
  evaluateWindowsNtfsAclEntries,
  getCurrentWindowsIdentity,
  parseIcaclsOutput,
  parseProducerSessionRecord,
  resolveDefaultProducerSessionPath,
  type AclAceEntry,
  type AclVerificationResult,
  type ProducerSessionParseResult,
  type ProducerSessionRecord,
  type ProducerSessionStoreOptions,
  type SessionAclProvider,
  type SessionRemoveOutcome,
  type WindowsIdentityInfo,
} from "./producer-session-store.js";
export {
  LocalBridgeServer,
  createLocalBridgeServer,
} from "./bridge-server.js";
