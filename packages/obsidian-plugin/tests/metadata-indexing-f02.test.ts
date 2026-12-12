import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { VaultSnapshotSchema } from "@academic-os/contracts";
import { parseMarkdownFrontmatter } from "@academic-os/domain";
import {
  createLocalBridgeServer,
  type LocalBridgeServer,
} from "@academic-os/local-bridge";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AcademicOsSyncController,
  MetadataIndexingMonitor,
  PluginLogger,
  ReadOnlyVaultReader,
  type CachedNoteMetadata,
  type MetadataCacheReadinessPort,
  type ReadOnlyObsidianVaultPort,
  type VaultFileEntry,
} from "../src/index.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const TEST_VAULT_FIXTURE_DIR = resolve(__dirname, "../../../fixtures/test-vault");

const tempDirs: string[] = [];
const activeServers: LocalBridgeServer[] = [];
const activeControllers: AcademicOsSyncController[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function httpGetJson(
  port: number,
  path: string,
  token: string,
): Promise<{ readonly statusCode: number; readonly json: unknown }> {
  return new Promise((resolvePromise, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path,
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolvePromise({
            statusCode: res.statusCode ?? 0,
            json: JSON.parse(Buffer.concat(chunks).toString("utf8")),
          });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 5_000,
  intervalMs = 15,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

afterEach(async () => {
  vi.useRealTimers();
  while (activeControllers.length > 0) {
    const ctrl = activeControllers.pop();
    if (ctrl !== undefined) {
      await ctrl.stop();
    }
  }
  while (activeServers.length > 0) {
    const srv = activeServers.pop();
    if (srv !== undefined) {
      await srv.stop();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Mission 006.1 (F-02) — Estados Explícitos do MetadataCache (pending | complete | partial)", () => {
  it("resolves immediately as 'complete' when MetadataCache is already indexed before startup (and registers listener BEFORE checking)", async () => {
    const callOrder: string[] = [];
    let unsubscribed = false;
    const logger = new PluginLogger();

    const port: MetadataCacheReadinessPort = {
      subscribeResolved: () => {
        callOrder.push("subscribeResolved");
        return () => {
          unsubscribed = true;
        };
      },
      getIndexingProgress: () => {
        callOrder.push("getIndexingProgress");
        return { totalMarkdownFiles: 19, indexedFiles: 19 };
      },
    };

    const monitor = new MetadataIndexingMonitor({ port, logger, timeoutMs: 1_500 });
    expect(monitor.getState()).toBe("pending");

    const result = await monitor.waitForInitialIndexing();
    expect(callOrder[0]).toBe("subscribeResolved");
    expect(callOrder[1]).toBe("getIndexingProgress");
    expect(result).toEqual({
      state: "complete",
      aborted: false,
      indexedFiles: 19,
      totalMarkdownFiles: 19,
      lastProgressError: null,
    });
    expect(monitor.getState()).toBe("complete");

    monitor.dispose();
    expect(unsubscribed).toBe(true);
  });

  it("handles MetadataCache resolving synchronously immediately upon listener registration (zero race window)", async () => {
    let indexed = 0;
    const logger = new PluginLogger();

    const port: MetadataCacheReadinessPort = {
      subscribeResolved: (cb) => {
        // Simulate `resolved` firing immediately after listener registration before progress check finishes
        indexed = 10;
        cb();
        return () => undefined;
      },
      getIndexingProgress: () => ({
        totalMarkdownFiles: 10,
        indexedFiles: indexed,
      }),
    };

    const monitor = new MetadataIndexingMonitor({ port, logger, timeoutMs: 1_500 });
    const result = await monitor.waitForInitialIndexing();
    expect(result.state).toBe("complete");
    expect(result.aborted).toBe(false);
    expect(monitor.getSnapshot().resolvedEventReceived).toBe(true);
    monitor.dispose();
  });

  it("transitions pending -> complete when resolved fires during the wait window before timeout", async () => {
    let triggerResolved: (() => void) | undefined;
    let indexed = 4;
    const logger = new PluginLogger();

    const port: MetadataCacheReadinessPort = {
      subscribeResolved: (cb) => {
        triggerResolved = cb;
        return () => {
          triggerResolved = undefined;
        };
      },
      getIndexingProgress: () => ({
        totalMarkdownFiles: 19,
        indexedFiles: indexed,
      }),
    };

    const monitor = new MetadataIndexingMonitor({ port, logger, timeoutMs: 1_500 });
    const waitPromise = monitor.waitForInitialIndexing();
    expect(monitor.getState()).toBe("pending");

    // Premature intermediate `resolved` while only 4/19 files are indexed must NOT claim complete
    triggerResolved?.();
    expect(monitor.getState()).toBe("pending");
    expect(monitor.getSnapshot().resolvedEventReceived).toBe(false);

    indexed = 19;
    triggerResolved?.();

    const result = await waitPromise;
    expect(result.state).toBe("complete");
    expect(result.aborted).toBe(false);
    expect(monitor.getSnapshot().timedOut).toBe(false);
    expect(monitor.getSnapshot().resolvedEventReceived).toBe(true);
    monitor.dispose();
  });

  it("transitions pending -> partial at 1,500ms timeout without claiming complete, then transitions partial -> complete and triggers reconciliation when resolved fires later", async () => {
    vi.useFakeTimers();
    let triggerResolved: (() => void) | undefined;
    let indexed = 6;
    let lateResolvedCalls = 0;
    const logger = new PluginLogger();

    const port: MetadataCacheReadinessPort = {
      subscribeResolved: (cb) => {
        triggerResolved = cb;
        return () => {
          triggerResolved = undefined;
        };
      },
      getIndexingProgress: () => ({
        totalMarkdownFiles: 19,
        indexedFiles: indexed,
      }),
    };

    const monitor = new MetadataIndexingMonitor({
      port,
      logger,
      timeoutMs: 1_500,
      onLateResolved: () => {
        lateResolvedCalls += 1;
      },
    });

    const waitPromise = monitor.waitForInitialIndexing();
    expect(monitor.getState()).toBe("pending");

    await vi.advanceTimersByTimeAsync(1_499);
    expect(monitor.getState()).toBe("pending");

    await vi.advanceTimersByTimeAsync(1);
    const result = await waitPromise;
    expect(result.state).toBe("partial");
    expect(result.aborted).toBe(false);
    expect(monitor.getState()).toBe("partial");
    expect(monitor.getSnapshot().timedOut).toBe(true);
    expect(lateResolvedCalls).toBe(0);

    // Later `resolved` fires -> transitions partial -> complete and calls onLateResolved
    indexed = 19;
    triggerResolved?.();
    expect(monitor.getState()).toBe("complete");
    expect(monitor.getSnapshot().resolvedEventReceived).toBe(true);
    expect(lateResolvedCalls).toBe(1);

    monitor.dispose();
  });

  it("cleans up timer and listener cleanly when plugin unloads while waiting for indexing", async () => {
    let listenerActive = false;
    let lateResolvedCalls = 0;
    let triggerResolved: (() => void) | undefined;
    const logger = new PluginLogger();

    const port: MetadataCacheReadinessPort = {
      subscribeResolved: (cb) => {
        listenerActive = true;
        triggerResolved = cb;
        return () => {
          listenerActive = false;
          triggerResolved = undefined;
        };
      },
      getIndexingProgress: () => ({
        totalMarkdownFiles: 19,
        indexedFiles: 2,
      }),
    };

    const tempRoot = createTempDir("academic-os-f02-unload-");
    const sessionFilePath = join(tempRoot, "session", "producer-session.json");
    let bridgeReadAttempted = false;

    const controller = new AcademicOsSyncController({
      vaultPort: {
        getVaultName: () => "academic-os-f02-unload-vault",
        getVaultBasePath: () => join(tempRoot, "vault"),
        getMarkdownFiles: () => {
          bridgeReadAttempted = true;
          return [];
        },
        cachedRead: async () => "",
        getFileCache: () => null,
        getObsidianVersion: () => "1.15.1",
      },
      metadataReadinessPort: port,
      metadataIndexingTimeoutMs: 1_500,
      pluginVersion: "0.0.1",
      sessionFilePath,
    });
    activeControllers.push(controller);

    const startPromise = controller.start();
    expect(listenerActive).toBe(true);
    expect(controller.getRuntimeStatus().metadataIndexingState).toBe("pending");

    // Unload plugin WHILE waiting for MetadataCache indexing
    await controller.stop();
    await startPromise;

    expect(listenerActive).toBe(false);
    expect(bridgeReadAttempted).toBe(false);
    expect(controller.getRuntimeStatus().bridgeMetrics).toBeNull();

    // Late resolved after unload is completely ignored
    triggerResolved?.();
    expect(lateResolvedCalls).toBe(0);
    expect(logger.getEntries()).toHaveLength(0);
  });

  it("sends explicit partial snapshot on timeout, marks snapshotFullyIndexed=false, and automatically reconciles to complete when resolved arrives later (End-to-End with real Bridge)", async () => {
    const tempRoot = createTempDir("academic-os-f02-e2e-");
    const sessionFilePath = join(tempRoot, "session", "producer-session.json");

    const bridge = createLocalBridgeServer({
      port: 0,
      heartbeatIntervalMs: 0,
      referenceDate: "2026-12-09",
      producerSessionFilePath: sessionFilePath,
    });
    activeServers.push(bridge);
    const addr = await bridge.start();

    // Load fixtures/test-vault and simulate slow MetadataCache:
    // Initially only 50% of files are indexed and one newly added unparsed assessment isn't in cache yet
    const files: Array<{
      readonly entry: VaultFileEntry;
      readonly content: string;
      readonly parsedCache: CachedNoteMetadata;
    }> = [];
    function loadDir(rootDir: string, curDir = rootDir): void {
      for (const item of readdirSync(curDir, { withFileTypes: true }).sort(
        (a, b) => a.name.localeCompare(b.name),
      )) {
        const full = join(curDir, item.name);
        if (item.isDirectory()) {
          loadDir(rootDir, full);
        } else if (item.isFile() && item.name.toLowerCase().endsWith(".md")) {
          const relPath = relative(rootDir, full).replaceAll("\\", "/");
          const content = readFileSync(full, "utf8");
          const parsed = parseMarkdownFrontmatter(content, relPath);
          files.push({
            entry: {
              path: relPath,
              basename: item.name.slice(0, -3),
              extension: "md",
              mtimeMs: 1765320000000,
            },
            content,
            parsedCache: parsed.hasFrontmatter
              ? {
                  frontmatter: {
                    position: { start: { line: 0 }, end: { line: 4 } },
                    ...parsed.properties,
                  },
                }
              : { tags: [] },
          });
        }
      }
    }
    loadDir(TEST_VAULT_FIXTURE_DIR);

    // Add a synthetic note with unindented YAML list (requires MetadataCache to parse cleanly)
    const lateNotePath = "gestão/avaliação tardia 50%.md";
    const lateNoteContent = `---\ncadeira: gestão\ndata_avaliacao: 2027-01-27\npeso: 50%\nnota: 16\ntags:\n- exame\n---\n# Tardia\n`;
    files.push({
      entry: {
        path: lateNotePath,
        basename: "avaliação tardia 50%",
        extension: "md",
        mtimeMs: 1765320000000,
      },
      content: lateNoteContent,
      parsedCache: {
        frontmatter: {
          position: { start: { line: 0 }, end: { line: 7 } },
          cadeira: "gestão",
          data_avaliacao: "2027-01-27",
          peso: "50%",
          nota: 16,
          tags: ["exame"],
        },
      },
    });

    let cacheFullyResolved = false;
    let triggerResolved: (() => void) | undefined;

    const vaultPort: ReadOnlyObsidianVaultPort = {
      getVaultName: () => "academic-os-f02-e2e-vault",
      getVaultBasePath: () => join(tempRoot, "vault"),
      getMarkdownFiles: () => files.map((f) => f.entry),
      cachedRead: async (entry) =>
        files.find((f) => f.entry.path === entry.path)?.content ?? "",
      getFileCache: (entry) => {
        if (!cacheFullyResolved && entry.path === lateNotePath) {
          return null;
        }
        return files.find((f) => f.entry.path === entry.path)?.parsedCache ?? null;
      },
      getObsidianVersion: () => "1.15.1",
    };

    const readinessPort: MetadataCacheReadinessPort = {
      getIndexingProgress: () => ({
        totalMarkdownFiles: files.length,
        indexedFiles: cacheFullyResolved ? files.length : files.length - 1,
      }),
      subscribeResolved: (cb) => {
        triggerResolved = cb;
        return () => {
          triggerResolved = undefined;
        };
      },
    };

    const controller = new AcademicOsSyncController({
      vaultPort,
      metadataReadinessPort: readinessPort,
      metadataIndexingTimeoutMs: 80,
      pluginVersion: "0.0.1",
      sessionFilePath,
      origin: "app://obsidian.md",
      referenceDate: "2026-12-09",
    });
    activeControllers.push(controller);

    await controller.start();

    // 1. After timeout: state MUST be explicitly "partial", NEVER "complete"
    const partialStatus = controller.getRuntimeStatus();
    expect(partialStatus.metadataIndexingState).toBe("partial");
    expect(partialStatus.lastSnapshotIndexingState).toBe("partial");
    expect(partialStatus.snapshotFullyIndexed).toBe(false);
    expect(partialStatus.bridgeMetrics?.snapshotsConfirmedCount).toBe(1);
    expect(partialStatus.lastSnapshotMetadataMetrics.totalMarkdownFiles).toBe(
      files.length,
    );
    expect(partialStatus.lastSnapshotMetadataMetrics.indexedFilesCount).toBe(
      files.length - 1,
    );
    expect(partialStatus.lastSnapshotMetadataMetrics.rawFallbackFilesCount).toBe(
      1,
    );

    // 2. Now Obsidian finishes indexing and fires `resolved` -> automatic full reconciliation!
    cacheFullyResolved = true;
    triggerResolved?.();

    await waitForCondition(() => {
      const st = controller.getRuntimeStatus();
      return (
        st.metadataIndexingState === "complete" &&
        st.snapshotFullyIndexed === true &&
        (st.bridgeMetrics?.snapshotsConfirmedCount ?? 0) >= 2
      );
    });

    const completeStatus = controller.getRuntimeStatus();
    expect(completeStatus.lastSnapshotIndexingState).toBe("complete");
    expect(completeStatus.snapshotFullyIndexed).toBe(true);
    expect(completeStatus.lastSnapshotMetadataMetrics.indexedFilesCount).toBe(
      files.length,
    );
    expect(completeStatus.lastSnapshotMetadataMetrics.rawFallbackFilesCount).toBe(
      0,
    );

    const reconciledSnap = VaultSnapshotSchema.parse(
      (await httpGetJson(addr.port, "/snapshot", bridge.getConsumerToken()))
        .json,
    );
    expect(
      reconciledSnap.assessments.some(
        (a) => a.notePath === lateNotePath && a.grade === 16,
      ),
    ).toBe(true);
  });
});

describe("Mission 006.1 (Secção 5) — Separação Clara de Métricas do MetadataCache", () => {
  it("reports totalMarkdownFiles, indexedFilesCount, filesWithFrontmatterCount, and rawFallbackFilesCount independently", async () => {
    const logger = new PluginLogger();
    const syntheticFiles: Array<{
      readonly entry: VaultFileEntry;
      readonly content: string;
      readonly cache: CachedNoteMetadata | null;
    }> = [
      {
        entry: {
          path: "gestão/avaliação 50%.md",
          basename: "avaliação 50%",
          extension: "md",
          mtimeMs: 1765320000000,
        },
        content: `---\ncadeira: gestão\ndata_avaliacao: 2027-01-20\npeso: 50%\n---\n`,
        cache: {
          frontmatter: {
            position: { start: { line: 0 } },
            cadeira: "gestão",
            data_avaliacao: "2027-01-20",
            peso: "50%",
          },
        },
      },
      {
        // Indexed in MetadataCache, but has NO frontmatter properties (only headings/tags)
        entry: {
          path: "README.md",
          basename: "README",
          extension: "md",
          mtimeMs: 1765320000000,
        },
        content: "# Vault Sintético\nSem frontmatter.\n",
        cache: { tags: [] },
      },
      {
        // Not indexed yet / malformed YAML despite '---' fence -> raw fallback
        entry: {
          path: "gestão/malformada.md",
          basename: "malformada",
          extension: "md",
          mtimeMs: 1765320000000,
        },
        content: `---\ncadeira: [unterminated\n---\n`,
        cache: null,
      },
      {
        // Not indexed yet and no frontmatter fence
        entry: {
          path: "notas-soltas.md",
          basename: "notas-soltas",
          extension: "md",
          mtimeMs: 1765320000000,
        },
        content: "Texto simples sem YAML.\n",
        cache: null,
      },
    ];

    const reader = new ReadOnlyVaultReader({
      vaultPort: {
        getVaultName: () => "metrics-vault",
        getVaultBasePath: () => "C:\\temp\\metrics-vault",
        getMarkdownFiles: () => syntheticFiles.map((f) => f.entry),
        cachedRead: async (file) =>
          syntheticFiles.find((f) => f.entry.path === file.path)?.content ?? "",
        getFileCache: (file) =>
          syntheticFiles.find((f) => f.entry.path === file.path)?.cache ?? null,
        getObsidianVersion: () => "1.15.1",
      },
      vaultId: "metrics-vault-01",
      pluginVersion: "0.0.1",
      referenceDate: "2026-12-09",
      logger,
    });

    const outcome = await reader.buildSnapshotWithMetadata(1);
    expect(outcome.metadataMetrics).toEqual({
      totalMarkdownFiles: 4,
      indexedFilesCount: 2, // gestão/avaliação 50%.md + README.md
      filesWithFrontmatterCount: 1, // ONLY gestão/avaliação 50%.md
      rawFallbackFilesCount: 1, // ONLY gestão/malformada.md
    });
    expect(reader.getLastSnapshotStats()).toMatchObject({
      totalMarkdownFiles: 4,
      indexedFilesCount: 2,
      filesWithFrontmatterCount: 1,
      rawFallbackFilesCount: 1,
    });
  });
});
