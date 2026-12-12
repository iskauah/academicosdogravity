export {
  PluginLogger,
  type PluginLogEntry,
  type PluginLogLevel,
  type PluginLogSink,
} from "./plugin-logger.js";
export {
  PRODUCTION_VAULT_NAME,
  evaluateVaultSafety,
  type VaultSafetyCheckInput,
  type VaultSafetyCheckResult,
} from "./vault-safety-guard.js";
export {
  PRODUCER_SESSION_SCHEMA_VERSION,
  createWindowsCredentialAclVerifier,
  readProducerSessionCredential,
  resolveProducerSessionFilePath,
  type CredentialAclVerifier,
  type ProducerSessionCredential,
  type SessionAclCheck,
  type SessionAclEntry,
  type SessionCredentialReadResult,
  type WindowsIdentity,
} from "./session-credential-reader.js";
export {
  MetadataIndexingMonitor,
  type MetadataCacheReadinessPort,
  type MetadataIndexingMonitorOptions,
  type MetadataIndexingSnapshot,
  type MetadataIndexingState,
  type MetadataIndexingWaitResult,
} from "./metadata-indexing-monitor.js";
export {
  ReadOnlyVaultReader,
  computeSha256Hex,
  deriveVaultId,
  extractNormalizedTags,
  isExcludedVaultPath,
  normalizeSemverVersion,
  sanitizeObsidianFrontmatter,
  type CachedNoteMetadata,
  type ReadOnlyObsidianVaultPort,
  type ReadOnlyVaultReaderOptions,
  type VaultFileEntry,
  type VaultSnapshotMetadataMetrics,
  type VaultSnapshotReadOutcome,
} from "./vault-reader.js";
export {
  BridgeProducerClient,
  type BridgeClientMetrics,
  type BridgeConnectionState,
  type BridgeProducerClientOptions,
  type OutgoingProducerMessage,
} from "./bridge-client.js";
export {
  AcademicOsSyncController,
  type SyncControllerOptions,
  type SyncControllerRuntimeStatus,
} from "./sync-controller.js";
