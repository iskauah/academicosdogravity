import {
  FileSystemAdapter,
  Plugin,
  TFile,
  apiVersion,
  type CachedMetadata,
  type TAbstractFile,
} from "obsidian";
import { CONTRACT_SCHEMA_VERSION } from "@academic-os/contracts";
import type { MetadataCacheReadinessPort } from "./metadata-indexing-monitor.js";
import {
  AcademicOsSyncController,
  type SyncControllerRuntimeStatus,
} from "./sync-controller.js";
import type {
  CachedNoteMetadata,
  ReadOnlyObsidianVaultPort,
  VaultFileEntry,
} from "./vault-reader.js";

function toVaultFileEntry(file: TFile): VaultFileEntry {
  return {
    path: file.path,
    basename: file.basename,
    extension: file.extension,
    mtimeMs: file.stat.mtime,
  };
}

function toCachedNoteMetadata(
  cache: CachedMetadata | null,
): CachedNoteMetadata | null {
  if (cache === null) {
    return null;
  }
  return {
    frontmatter: cache.frontmatter as Readonly<Record<string, unknown>> | undefined,
    tags: cache.tags,
  };
}

function resolveObsidianRuntimeOrigin(): string | undefined {
  if (
    typeof window !== "undefined" &&
    typeof window.location?.origin === "string" &&
    window.location.origin.length > 0 &&
    window.location.origin !== "null"
  ) {
    return window.location.origin;
  }
  return undefined;
}

/**
 * Academic OS Bridge — Obsidian Plugin (PoC v0.1, strictly Read-Only).
 *
 * Security & synchronization invariants:
 * - Never calls Plugin.saveData() for credentials or secrets.
 * - Never creates, modifies, renames, or deletes any file in any Vault.
 * - Blocks execution unconditionally if attached to the production Vault or ambiguous paths.
 * - Registers Vault & MetadataCache listeners IMMEDIATELY after VaultSafetyGuard passes and
 *   BEFORE initial indexing wait / snapshot reading (F-01).
 * - Tracks explicit MetadataCache indexing states (`pending` | `complete` | `partial`) with
 *   reconciliation upon late `resolved` and clean abort on unload (F-02).
 */
export default class AcademicOsPlugin extends Plugin {
  readonly schemaVersion = CONTRACT_SCHEMA_VERSION;
  #controller: AcademicOsSyncController | undefined;
  #unloaded = false;

  getRuntimeStatus(): SyncControllerRuntimeStatus | null {
    return this.#controller?.getRuntimeStatus() ?? null;
  }

  override onload(): void {
    this.#unloaded = false;
    const fileMap = new Map<string, TFile>();

    const vaultPort: ReadOnlyObsidianVaultPort = {
      getVaultName: () => this.app.vault.getName(),
      getVaultBasePath: () => {
        const adapter = this.app.vault.adapter;
        return adapter instanceof FileSystemAdapter
          ? adapter.getBasePath()
          : null;
      },
      getMarkdownFiles: () => {
        const files = this.app.vault.getMarkdownFiles();
        fileMap.clear();
        for (const f of files) {
          fileMap.set(f.path, f);
        }
        return files.map(toVaultFileEntry);
      },
      cachedRead: async (entry: VaultFileEntry) => {
        const existing =
          fileMap.get(entry.path) ??
          this.app.vault.getAbstractFileByPath(entry.path);
        if (!(existing instanceof TFile)) {
          throw new Error(`Markdown file "${entry.path}" is no longer available`);
        }
        return this.app.vault.cachedRead(existing);
      },
      getFileCache: (entry: VaultFileEntry) => {
        const existing =
          fileMap.get(entry.path) ??
          this.app.vault.getAbstractFileByPath(entry.path);
        if (!(existing instanceof TFile)) {
          return null;
        }
        return toCachedNoteMetadata(this.app.metadataCache.getFileCache(existing));
      },
      getObsidianVersion: () =>
        typeof apiVersion === "string" && apiVersion.length > 0
          ? apiVersion
          : "1.15.1",
    };

    const metadataReadinessPort: MetadataCacheReadinessPort = {
      getIndexingProgress: () => {
        const files = this.app.vault.getMarkdownFiles();
        let indexedFiles = 0;
        for (const file of files) {
          if (this.app.metadataCache.getFileCache(file) !== null) {
            indexedFiles += 1;
          }
        }
        return {
          totalMarkdownFiles: files.length,
          indexedFiles,
        };
      },
      subscribeResolved: (callback: () => void) => {
        const ref = this.app.metadataCache.on("resolved", callback);
        return () => {
          this.app.metadataCache.offref(ref);
        };
      },
    };

    const controller = new AcademicOsSyncController({
      vaultPort,
      metadataReadinessPort,
      pluginVersion: this.manifest.version,
      origin: resolveObsidianRuntimeOrigin(),
    });
    this.#controller = controller;

    this.app.workspace.onLayoutReady(() => {
      if (this.#unloaded || this.#controller !== controller) {
        return;
      }

      // 1. Validate VaultSafetyGuard FIRST and arm the startup buffer before any Vault read
      const safety = controller.prepare();
      if (!safety.allowed) {
        return;
      }

      // 2. Register ALL strictly read-only listeners IMMEDIATELY after safety clearance
      //    and BEFORE MetadataCache wait or initial snapshot scan (F-01).
      this.registerEvent(
        this.app.metadataCache.on(
          "changed",
          (file: TFile, data: string, cache: CachedMetadata) => {
            fileMap.set(file.path, file);
            void controller.handleMetadataChanged(
              toVaultFileEntry(file),
              data,
              toCachedNoteMetadata(cache),
            );
          },
        ),
      );

      this.registerEvent(
        this.app.vault.on("create", (file: TAbstractFile) => {
          if (file instanceof TFile) {
            fileMap.set(file.path, file);
            void controller.handleVaultFileCreateOrModify(
              toVaultFileEntry(file),
            );
          }
        }),
      );

      this.registerEvent(
        this.app.vault.on("modify", (file: TAbstractFile) => {
          if (file instanceof TFile) {
            fileMap.set(file.path, file);
            void controller.handleVaultFileCreateOrModify(
              toVaultFileEntry(file),
            );
          }
        }),
      );

      this.registerEvent(
        this.app.vault.on("rename", (file: TAbstractFile, oldPath: string) => {
          if (file instanceof TFile) {
            fileMap.delete(oldPath);
            fileMap.set(file.path, file);
            void controller.handleVaultFileRenamed(
              toVaultFileEntry(file),
              oldPath,
            );
          }
        }),
      );

      this.registerEvent(
        this.app.vault.on("delete", (file: TAbstractFile) => {
          if (file instanceof TFile) {
            fileMap.delete(file.path);
            void controller.handleVaultFileDeleted(file.path);
          }
        }),
      );

      // 3. Begin MetadataCache indexing monitor + Bridge connect + initial snapshot + buffer drain
      void controller.start();
    });
  }

  override onunload(): void {
    this.#unloaded = true;
    const controller = this.#controller;
    this.#controller = undefined;
    if (controller !== undefined) {
      void controller.stop();
    }
  }
}
