import { createHash, randomUUID } from "node:crypto";
import {
  NoteDeletedSchema,
  NoteRenamedSchema,
  NoteUpsertedSchema,
  PROTOCOL_VERSION,
  ProtocolVersionSchema,
  type ContentHash,
  type FrontmatterRecord,
  type FrontmatterValue,
  type IsoDate,
  type NoteDeleted,
  type NoteRenamed,
  type NoteUpserted,
  type VaultId,
  type VaultPath,
} from "@academic-os/contracts";
import {
  buildVaultSnapshot,
  compareStringsDeterministic,
  createCourseCatalog,
  getBasenameWithoutMd,
  getPathSegments,
  isMarkdownFilePath,
  normalizeUnicodeNfc,
  normalizeVaultPath,
  resolveDocumentedCourseId,
  type CourseCatalog,
  type RawVaultFile,
  type SnapshotBuildResult,
} from "@academic-os/domain";
import type { PluginLogger } from "./plugin-logger.js";

export interface VaultFileEntry {
  readonly path: string;
  readonly basename: string;
  readonly extension: string;
  readonly mtimeMs: number;
}

export interface CachedNoteMetadata {
  readonly frontmatter?: Readonly<Record<string, unknown>> | undefined;
  readonly tags?: ReadonlyArray<{ readonly tag: string }> | undefined;
}

/**
 * Strictly READ-ONLY port over Obsidian's Vault and MetadataCache APIs.
 * Exposes zero write/modify/rename/delete/saveData methods by construction.
 */
export interface ReadOnlyObsidianVaultPort {
  readonly getVaultName: () => string;
  readonly getVaultBasePath: () => string | null;
  readonly getMarkdownFiles: () => readonly VaultFileEntry[];
  readonly cachedRead: (file: VaultFileEntry) => Promise<string>;
  readonly getFileCache: (file: VaultFileEntry) => CachedNoteMetadata | null;
  readonly getObsidianVersion: () => string;
}

export function computeSha256Hex(content: string): ContentHash {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

export function deriveVaultId(
  vaultName: string,
  canonicalVaultPath: string,
): VaultId {
  const slug = normalizeUnicodeNfc(vaultName)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  const pathDigest = createHash("sha256")
    .update(canonicalVaultPath, "utf8")
    .digest("hex")
    .slice(0, 12);
  return `${slug.length > 0 ? slug : "vault"}-${pathDigest}`;
}

export function normalizeSemverVersion(
  rawVersion: string,
  fallback = "1.15.1",
): string {
  const trimmed = rawVersion.trim();
  const direct = ProtocolVersionSchema.safeParse(trimmed);
  if (direct.success) {
    return direct.data;
  }
  const prefixMatch = /^(\d+\.\d+\.\d+)/.exec(trimmed);
  if (prefixMatch?.[1] !== undefined) {
    const coerced = ProtocolVersionSchema.safeParse(prefixMatch[1]);
    if (coerced.success) {
      return coerced.data;
    }
  }
  return fallback;
}

function formatDateToIso(value: Date): string | undefined {
  if (Number.isNaN(value.getTime())) {
    return undefined;
  }
  const y = String(value.getUTCFullYear()).padStart(4, "0");
  const m = String(value.getUTCMonth() + 1).padStart(2, "0");
  const d = String(value.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function sanitizeFrontmatterScalar(
  value: unknown,
): { readonly ok: true; readonly value: string | number | boolean | null } | { readonly ok: false } {
  if (value === null) {
    return { ok: true, value: null };
  }
  if (typeof value === "string") {
    return { ok: true, value: normalizeUnicodeNfc(value) };
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return { ok: true, value };
  }
  if (typeof value === "boolean") {
    return { ok: true, value };
  }
  if (value instanceof Date) {
    const iso = formatDateToIso(value);
    if (iso !== undefined) {
      return { ok: true, value: iso };
    }
  }
  return { ok: false };
}

/**
 * Sanitizes Obsidian's MetadataCache frontmatter into a protocol-valid FrontmatterRecord
 * without running a second YAML parser. Reports unsupported nested entries explicitly.
 */
export function sanitizeObsidianFrontmatter(
  rawFrontmatter: Readonly<Record<string, unknown>> | undefined,
  notePath: string,
  logger?: PluginLogger,
): FrontmatterRecord {
  if (rawFrontmatter === undefined) {
    return {};
  }

  const out: Record<string, FrontmatterValue> = {};
  for (const [rawKey, rawValue] of Object.entries(rawFrontmatter)) {
    // Strip Obsidian internal metadata position property
    if (rawKey === "position") {
      continue;
    }

    const key = normalizeUnicodeNfc(rawKey).trim();
    if (key.length === 0 || key.length > 128) {
      logger?.warn(
        "vault.frontmatter_key_skipped",
        `Skipped invalid frontmatter key in "${notePath}"`,
        { notePath },
      );
      continue;
    }

    if (rawValue === undefined) {
      continue;
    }

    if (Array.isArray(rawValue)) {
      const sanitizedItems: Array<string | number | boolean | null> = [];
      let hadUnsupported = false;
      for (const item of rawValue) {
        const scalar = sanitizeFrontmatterScalar(item);
        if (scalar.ok) {
          sanitizedItems.push(scalar.value);
        } else {
          hadUnsupported = true;
        }
      }
      if (hadUnsupported) {
        logger?.warn(
          "vault.frontmatter_value_sanitized",
          `Dropped unsupported non-scalar array item(s) for key "${key}" in "${notePath}"`,
          { notePath, key },
        );
      }
      out[key] = sanitizedItems;
      continue;
    }

    const scalar = sanitizeFrontmatterScalar(rawValue);
    if (scalar.ok) {
      out[key] = scalar.value;
    } else {
      logger?.warn(
        "vault.frontmatter_value_skipped",
        `Skipped unsupported non-scalar frontmatter value for key "${key}" in "${notePath}"`,
        { notePath, key },
      );
    }
  }

  return out;
}

export function extractNormalizedTags(
  cache: CachedNoteMetadata | null,
): readonly string[] {
  const tags = new Set<string>();

  if (cache?.tags !== undefined) {
    for (const entry of cache.tags) {
      const cleaned = normalizeUnicodeNfc(entry.tag)
        .trim()
        .replace(/^#+/, "");
      if (cleaned.length > 0 && cleaned.length <= 128) {
        tags.add(cleaned);
      }
    }
  }

  const fmTags = cache?.frontmatter?.["tags"] ?? cache?.frontmatter?.["tag"];
  if (typeof fmTags === "string") {
    for (const part of fmTags.split(/[\s,]+/)) {
      const cleaned = normalizeUnicodeNfc(part).trim().replace(/^#+/, "");
      if (cleaned.length > 0 && cleaned.length <= 128) {
        tags.add(cleaned);
      }
    }
  } else if (Array.isArray(fmTags)) {
    for (const item of fmTags) {
      if (typeof item === "string") {
        const cleaned = normalizeUnicodeNfc(item).trim().replace(/^#+/, "");
        if (cleaned.length > 0 && cleaned.length <= 128) {
          tags.add(cleaned);
        }
      }
    }
  }

  return [...tags].sort(compareStringsDeterministic);
}

function hasRawFrontmatterFence(content: string): boolean {
  const stripped = content.startsWith("\uFEFF") ? content.slice(1) : content;
  return /^---[ \t]*\r?\n/.test(stripped);
}

export function isExcludedVaultPath(normalizedPath: VaultPath): boolean {
  const segments = getPathSegments(normalizedPath);
  const first = segments[0]?.toLowerCase() ?? "";
  if (first === "templates" || first === ".obsidian" || first === ".trash") {
    return true;
  }
  const fileName = segments[segments.length - 1] ?? "";
  if (fileName.startsWith("_Index_of_")) {
    return true;
  }
  return false;
}

export interface VaultSnapshotMetadataMetrics {
  /** Total Markdown files enumerated in the Vault during the snapshot. */
  readonly totalMarkdownFiles: number;
  /** Total Markdown files present in Obsidian's MetadataCache (getFileCache(file) !== null). */
  readonly indexedFilesCount: number;
  /** Files whose MetadataCache entry contained relevant frontmatter properties (excluding internal `position`). */
  readonly filesWithFrontmatterCount: number;
  /** Files that fell back to raw Markdown frontmatter parsing because MetadataCache lacked frontmatter despite a `---` fence. */
  readonly rawFallbackFilesCount: number;
}

export interface ReadOnlyVaultReaderOptions {
  readonly vaultPort: ReadOnlyObsidianVaultPort;
  readonly vaultId: VaultId;
  readonly pluginVersion: string;
  readonly logger: PluginLogger;
  readonly referenceDate?: IsoDate;
  readonly now?: () => number;
}

export interface VaultSnapshotReadOutcome {
  readonly buildResult: SnapshotBuildResult;
  readonly capturedPaths: ReadonlySet<VaultPath>;
  readonly encounteredConcurrentReadDrift: boolean;
  readonly metadataMetrics: VaultSnapshotMetadataMetrics;
}

export class ReadOnlyVaultReader {
  readonly #port: ReadOnlyObsidianVaultPort;
  readonly #vaultId: VaultId;
  readonly #pluginVersion: string;
  readonly #logger: PluginLogger;
  readonly #referenceDate: IsoDate | undefined;
  readonly #now: () => number;
  readonly #courseCatalog: CourseCatalog = createCourseCatalog();
  readonly #knownHashes = new Map<VaultPath, ContentHash>();
  readonly #knownFingerprints = new Map<VaultPath, string>();
  #lastSnapshotMetrics: VaultSnapshotMetadataMetrics = {
    totalMarkdownFiles: 0,
    indexedFilesCount: 0,
    filesWithFrontmatterCount: 0,
    rawFallbackFilesCount: 0,
  };

  constructor(options: ReadOnlyVaultReaderOptions) {
    this.#port = options.vaultPort;
    this.#vaultId = options.vaultId;
    this.#pluginVersion = normalizeSemverVersion(options.pluginVersion, "0.0.1");
    this.#logger = options.logger;
    this.#referenceDate = options.referenceDate;
    this.#now = options.now ?? (() => Date.now());
  }

  getVaultId(): VaultId {
    return this.#vaultId;
  }

  getKnownHash(notePath: VaultPath): ContentHash | undefined {
    return this.#knownHashes.get(notePath);
  }

  getLastSnapshotStats(): {
    readonly totalMarkdownFiles: number;
    readonly indexedFilesCount: number;
    readonly filesWithFrontmatterCount: number;
    readonly rawFallbackFilesCount: number;
    /** Backward-compatible alias for filesWithFrontmatterCount. */
    readonly metadataCacheHits: number;
    /** Backward-compatible alias for rawFallbackFilesCount. */
    readonly rawFallbackHits: number;
  } {
    return {
      ...this.#lastSnapshotMetrics,
      metadataCacheHits: this.#lastSnapshotMetrics.filesWithFrontmatterCount,
      rawFallbackHits: this.#lastSnapshotMetrics.rawFallbackFilesCount,
    };
  }

  /**
   * Builds a contract-validated VaultSnapshot strictly read-only using Obsidian's
   * Vault + MetadataCache APIs and @academic-os/domain's buildVaultSnapshot.
   * Safely tolerates files that vanish/rename mid-enumeration and signals `encounteredConcurrentReadDrift`.
   */
  async buildSnapshotWithMetadata(
    sequence: number,
  ): Promise<VaultSnapshotReadOutcome> {
    const markdownFiles = [...this.#port.getMarkdownFiles()].sort((a, b) =>
      compareStringsDeterministic(a.path, b.path),
    );

    const rawFiles: RawVaultFile[] = [];
    const capturedPaths = new Set<VaultPath>();
    const nextHashes = new Map<VaultPath, ContentHash>();
    const nextFingerprints = new Map<VaultPath, string>();
    let indexedFilesCount = 0;
    let filesWithFrontmatterCount = 0;
    let rawFallbackFilesCount = 0;
    let encounteredConcurrentReadDrift = false;

    for (const file of markdownFiles) {
      let content: string;
      try {
        content = await this.#port.cachedRead(file);
      } catch {
        // File was deleted or renamed concurrently between getMarkdownFiles() and cachedRead().
        encounteredConcurrentReadDrift = true;
        this.#logger.warn(
          "vault.snapshot_concurrent_read_drift",
          `File "${file.path}" became unavailable during snapshot enumeration; reconciliation will ensure consistency`,
          { path: file.path },
        );
        continue;
      }

      const contentHash = computeSha256Hex(content);
      const normalizedPathRes = normalizeVaultPath(file.path);

      const cache = this.#port.getFileCache(file);
      if (cache !== null) {
        indexedFilesCount += 1;
      }

      const sanitizedFm = sanitizeObsidianFrontmatter(
        cache?.frontmatter,
        file.path,
        this.#logger,
      );
      const tags = extractNormalizedTags(cache);
      const hasCachedFrontmatter =
        cache?.frontmatter !== undefined &&
        Object.keys(cache.frontmatter).some((k) => k !== "position");

      if (normalizedPathRes.ok) {
        capturedPaths.add(normalizedPathRes.path);
        nextHashes.set(normalizedPathRes.path, contentHash);
        nextFingerprints.set(
          normalizedPathRes.path,
          `${contentHash}|${JSON.stringify(sanitizedFm)}|${JSON.stringify(tags)}`,
        );
      }

      if (hasCachedFrontmatter) {
        // Use Obsidian MetadataCache's parsed frontmatter directly (no duplicate YAML parser)
        filesWithFrontmatterCount += 1;
        rawFiles.push({
          path: file.path,
          frontmatter: sanitizedFm,
          contentHash,
        });
      } else if (hasRawFrontmatterFence(content)) {
        // MetadataCache produced no frontmatter despite a '---' fence (e.g. malformed YAML or unindexed):
        // forward rawContent so @academic-os/domain emits explicit MALFORMED_FRONTMATTER diagnostics.
        rawFallbackFilesCount += 1;
        rawFiles.push({
          path: file.path,
          rawContent: content,
          contentHash,
        });
      } else {
        rawFiles.push({
          path: file.path,
          frontmatter: {},
          contentHash,
        });
      }
    }

    const metadataMetrics: VaultSnapshotMetadataMetrics = {
      totalMarkdownFiles: markdownFiles.length,
      indexedFilesCount,
      filesWithFrontmatterCount,
      rawFallbackFilesCount,
    };
    this.#lastSnapshotMetrics = metadataMetrics;

    this.#knownHashes.clear();
    for (const [k, v] of nextHashes.entries()) {
      this.#knownHashes.set(k, v);
    }
    this.#knownFingerprints.clear();
    for (const [k, v] of nextFingerprints.entries()) {
      this.#knownFingerprints.set(k, v);
    }

    const nowMs = this.#now();
    const effectiveReferenceDate =
      this.#referenceDate ?? formatDateToIso(new Date(nowMs));

    const buildResult = buildVaultSnapshot(rawFiles, {
      vault: {
        vaultId: this.#vaultId,
        vaultName: normalizeUnicodeNfc(this.#port.getVaultName()),
        obsidianVersion: normalizeSemverVersion(
          this.#port.getObsidianVersion(),
          "1.15.1",
        ),
        pluginVersion: this.#pluginVersion,
      },
      messageId: randomUUID(),
      snapshotId: randomUUID(),
      timestamp: new Date(nowMs).toISOString(),
      sequence,
      ...(effectiveReferenceDate !== undefined
        ? { referenceDate: effectiveReferenceDate }
        : {}),
    });

    return {
      buildResult,
      capturedPaths,
      encounteredConcurrentReadDrift,
      metadataMetrics,
    };
  }

  async buildSnapshot(sequence: number): Promise<SnapshotBuildResult> {
    const outcome = await this.buildSnapshotWithMetadata(sequence);
    return outcome.buildResult;
  }

  /**
   * Builds a NoteUpserted event from a Markdown file using Obsidian's MetadataCache.
   * Returns `null` if the file is excluded/non-Markdown or if content hash did not change (dedup).
   */
  async buildNoteUpserted(options: {
    readonly file: VaultFileEntry;
    readonly sequence: number;
    readonly cachedContent?: string;
    readonly cacheOverride?: CachedNoteMetadata | null;
    readonly force?: boolean;
  }): Promise<NoteUpserted | null> {
    if (!isMarkdownFilePath(options.file.path)) {
      return null;
    }

    const pathResult = normalizeVaultPath(options.file.path);
    if (!pathResult.ok || isExcludedVaultPath(pathResult.path)) {
      return null;
    }

    const content =
      options.cachedContent ?? (await this.#port.cachedRead(options.file));
    const contentHash = computeSha256Hex(content);

    const cache =
      options.cacheOverride !== undefined
        ? options.cacheOverride
        : this.#port.getFileCache(options.file);
    const frontmatter = sanitizeObsidianFrontmatter(
      cache?.frontmatter,
      pathResult.path,
      this.#logger,
    );
    const tags = extractNormalizedTags(cache);
    const fingerprint = `${contentHash}|${JSON.stringify(frontmatter)}|${JSON.stringify(tags)}`;
    const previousFingerprint = this.#knownFingerprints.get(pathResult.path);

    if (!options.force && previousFingerprint === fingerprint) {
      return null;
    }

    this.#knownHashes.set(pathResult.path, contentHash);
    this.#knownFingerprints.set(pathResult.path, fingerprint);

    const firstSegment = getPathSegments(pathResult.path)[0];
    const courseId =
      firstSegment !== undefined
        ? resolveDocumentedCourseId(firstSegment, this.#courseCatalog)
        : undefined;

    const modifiedMs =
      Number.isFinite(options.file.mtimeMs) && options.file.mtimeMs > 0
        ? options.file.mtimeMs
        : this.#now();

    return NoteUpsertedSchema.parse({
      type: "note.upserted",
      protocolVersion: PROTOCOL_VERSION,
      messageId: randomUUID(),
      timestamp: new Date(this.#now()).toISOString(),
      vaultId: this.#vaultId,
      sequence: options.sequence,
      notePath: pathResult.path,
      title: getBasenameWithoutMd(pathResult.path),
      ...(courseId !== undefined ? { courseId } : {}),
      contentHash,
      modifiedAt: new Date(modifiedMs).toISOString(),
      frontmatter,
      tags: [...tags],
    });
  }

  /**
   * Builds a NoteRenamed event when a Markdown file is renamed or moved.
   */
  async buildNoteRenamed(options: {
    readonly file: VaultFileEntry;
    readonly oldPath: string;
    readonly sequence: number;
  }): Promise<NoteRenamed | null> {
    if (
      !isMarkdownFilePath(options.file.path) &&
      !isMarkdownFilePath(options.oldPath)
    ) {
      return null;
    }

    const oldNorm = normalizeVaultPath(options.oldPath);
    const newNorm = normalizeVaultPath(options.file.path);
    if (!oldNorm.ok || !newNorm.ok || oldNorm.path === newNorm.path) {
      return null;
    }

    // If BOTH old and new paths are inside excluded system/template locations, ignore.
    if (isExcludedVaultPath(oldNorm.path) && isExcludedVaultPath(newNorm.path)) {
      return null;
    }

    let contentHash = this.#knownHashes.get(oldNorm.path);
    const previousFingerprint = this.#knownFingerprints.get(oldNorm.path);
    this.#knownHashes.delete(oldNorm.path);
    this.#knownFingerprints.delete(oldNorm.path);
    if (contentHash === undefined && isMarkdownFilePath(newNorm.path)) {
      try {
        const content = await this.#port.cachedRead(options.file);
        contentHash = computeSha256Hex(content);
      } catch {
        contentHash = undefined;
      }
    }
    if (contentHash !== undefined) {
      this.#knownHashes.set(newNorm.path, contentHash);
    }
    if (previousFingerprint !== undefined) {
      this.#knownFingerprints.set(newNorm.path, previousFingerprint);
    }

    return NoteRenamedSchema.parse({
      type: "note.renamed",
      protocolVersion: PROTOCOL_VERSION,
      messageId: randomUUID(),
      timestamp: new Date(this.#now()).toISOString(),
      vaultId: this.#vaultId,
      sequence: options.sequence,
      oldPath: oldNorm.path,
      newPath: newNorm.path,
      ...(contentHash !== undefined ? { contentHash } : {}),
    });
  }

  /**
   * Builds a NoteDeleted event when a Markdown file is removed.
   */
  buildNoteDeleted(options: {
    readonly path: string;
    readonly sequence: number;
  }): NoteDeleted | null {
    if (!isMarkdownFilePath(options.path)) {
      return null;
    }

    const normalized = normalizeVaultPath(options.path);
    if (!normalized.ok || isExcludedVaultPath(normalized.path)) {
      return null;
    }

    const previousContentHash = this.#knownHashes.get(normalized.path);
    this.#knownHashes.delete(normalized.path);
    this.#knownFingerprints.delete(normalized.path);

    return NoteDeletedSchema.parse({
      type: "note.deleted",
      protocolVersion: PROTOCOL_VERSION,
      messageId: randomUUID(),
      timestamp: new Date(this.#now()).toISOString(),
      vaultId: this.#vaultId,
      sequence: options.sequence,
      notePath: normalized.path,
      ...(previousContentHash !== undefined ? { previousContentHash } : {}),
    });
  }
}
