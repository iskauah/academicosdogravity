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

function loadSyntheticVaultMap(): Map<
  string,
  { entry: VaultFileEntry; content: string; cache: CachedNoteMetadata }
> {
  const files = new Map<
    string,
    { entry: VaultFileEntry; content: string; cache: CachedNoteMetadata }
  >();
  function walk(rootDir: string, curDir = rootDir): void {
    for (const item of readdirSync(curDir, { withFileTypes: true }).sort(
      (a, b) => a.name.localeCompare(b.name),
    )) {
      const full = join(curDir, item.name);
      if (item.isDirectory()) {
        walk(rootDir, full);
      } else if (item.isFile() && item.name.toLowerCase().endsWith(".md")) {
        const relPath = relative(rootDir, full).replaceAll("\\", "/");
        const content = readFileSync(full, "utf8");
        const parsed = parseMarkdownFrontmatter(content, relPath);
        files.set(relPath, {
          entry: {
            path: relPath,
            basename: item.name.slice(0, -3),
            extension: "md",
            mtimeMs: 1765320000000,
          },
          content,
          cache: parsed.hasFrontmatter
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
  walk(TEST_VAULT_FIXTURE_DIR);
  return files;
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

describe("Mission 006.1.2 (F-05) — Atomic Invalidation of Stale Drain Batches on Reconciliation", () => {
  it("invalidates remaining stale batch events when MetadataCache resolves while an incremental event is actively in flight, sending ZERO stale events after the superseding snapshot", async () => {
    const tempRoot = createTempDir("academic-os-f05-late-resolved-");
    const sessionFilePath = join(tempRoot, "session", "producer-session.json");

    const bridge = createLocalBridgeServer({
      port: 0,
      heartbeatIntervalMs: 0,
      referenceDate: "2026-12-09",
      producerSessionFilePath: sessionFilePath,
    });
    activeServers.push(bridge);
    const addr = await bridge.start();

    const files = loadSyntheticVaultMap();
    const latePath = "gestão/avaliação tardia 20%.md";
    const lateEntry: VaultFileEntry = {
      path: latePath,
      basename: "avaliação tardia 20%",
      extension: "md",
      mtimeMs: 1765320000000,
    };
    files.set(latePath, {
      entry: lateEntry,
      content: `---\ncadeira: gestão\ndata_avaliacao: 2027-01-27\npeso: 20%\nnota: 17.5\ntags:\n- exame\n---\n`,
      cache: {
        frontmatter: {
          position: { start: { line: 0 }, end: { line: 6 } },
          cadeira: "gestão",
          data_avaliacao: "2027-01-27",
          peso: "20%",
          nota: 17.5,
          tags: ["exame"],
        },
      },
    });

    let cacheReady = false;
    let triggerResolved: (() => void) | undefined;
    let injectedDuringPartialSnapshot = false;
    let resolvedFiredWhileInFlight = false;
    const bufferedPromises: Array<Promise<boolean>> = [];

    const stale1Path = "gestão/lote-1 10%.md";
    const stale2Path = "gestão/lote-2 10%.md";
    const stale3Path = "gestão/lote-3 10%.md";

    const makeEntry = (p: string): VaultFileEntry => ({
      path: p,
      basename: p.split("/").pop()!.slice(0, -3),
      extension: "md",
      mtimeMs: 1765320001000,
    });

    const vaultPort: ReadOnlyObsidianVaultPort = {
      getVaultName: () => "academic-os-f05-vault",
      getVaultBasePath: () => join(tempRoot, "vault"),
      getMarkdownFiles: () => [...files.values()].map((f) => f.entry),
      cachedRead: async (file) => {
        // 1. During initial partial snapshot enumeration, buffer 3 events with OLD grades (4, 5, 6)
        if (
          !injectedDuringPartialSnapshot &&
          file.path === "microeconomia/trabalho de grupo exemplo 40%.md"
        ) {
          injectedDuringPartialSnapshot = true;

          // lote-1 uses cachedRead during drain (no cachedContent override) so we can pause right as it runs!
          const e1 = makeEntry(stale1Path);
          files.set(stale1Path, {
            entry: e1,
            content: `---\ncadeira: gestão\ndata_avaliacao: 2027-01-21\npeso: 10%\nnota: 4\n---\n`,
            cache: {
              frontmatter: {
                cadeira: "gestão",
                data_avaliacao: "2027-01-21",
                peso: "10%",
                nota: 4,
              },
            },
          });
          bufferedPromises.push(controller.handleVaultFileCreateOrModify(e1));

          // lote-2 & lote-3 carry STALE cachedContent/cacheOverride (nota: 5 and nota: 6)!
          // If the old batch were NOT invalidated, sending them AFTER reconciliation would overwrite 19 and 20!
          const e2 = makeEntry(stale2Path);
          const stale2Content = `---\ncadeira: gestão\ndata_avaliacao: 2027-01-22\npeso: 10%\nnota: 5\n---\n`;
          const stale2Cache: CachedNoteMetadata = {
            frontmatter: {
              cadeira: "gestão",
              data_avaliacao: "2027-01-22",
              peso: "10%",
              nota: 5,
            },
          };
          files.set(stale2Path, {
            entry: e2,
            content: stale2Content,
            cache: stale2Cache,
          });
          bufferedPromises.push(
            controller.handleMetadataChanged(e2, stale2Content, stale2Cache),
          );

          const e3 = makeEntry(stale3Path);
          const stale3Content = `---\ncadeira: gestão\ndata_avaliacao: 2027-01-23\npeso: 10%\nnota: 6\n---\n`;
          const stale3Cache: CachedNoteMetadata = {
            frontmatter: {
              cadeira: "gestão",
              data_avaliacao: "2027-01-23",
              peso: "10%",
              nota: 6,
            },
          };
          files.set(stale3Path, {
            entry: e3,
            content: stale3Content,
            cache: stale3Cache,
          });
          bufferedPromises.push(
            controller.handleMetadataChanged(e3, stale3Content, stale3Cache),
          );
        }

        // 2. While lote-1 is actively being processed in the drain loop (with lote-2 and lote-3 still in batch):
        //    update live Vault to NEW grades (19 and 20) and fire MetadataCache `resolved`!
        if (!resolvedFiredWhileInFlight && file.path === stale1Path) {
          resolvedFiredWhileInFlight = true;
          const fresh2Content = `---\ncadeira: gestão\ndata_avaliacao: 2027-01-22\npeso: 10%\nnota: 19\n---\n`;
          const fresh2Cache: CachedNoteMetadata = {
            frontmatter: {
              cadeira: "gestão",
              data_avaliacao: "2027-01-22",
              peso: "10%",
              nota: 19,
            },
          };
          files.set(stale2Path, {
            entry: makeEntry(stale2Path),
            content: fresh2Content,
            cache: fresh2Cache,
          });

          const fresh3Content = `---\ncadeira: gestão\ndata_avaliacao: 2027-01-23\npeso: 10%\nnota: 20\n---\n`;
          const fresh3Cache: CachedNoteMetadata = {
            frontmatter: {
              cadeira: "gestão",
              data_avaliacao: "2027-01-23",
              peso: "10%",
              nota: 20,
            },
          };
          files.set(stale3Path, {
            entry: makeEntry(stale3Path),
            content: fresh3Content,
            cache: fresh3Cache,
          });

          // Fire late `resolved` right after lote-1 is handed off into the wire (in-flight!)
          setTimeout(() => {
            cacheReady = true;
            triggerResolved?.();
          }, 0);
        }

        return files.get(file.path)?.content ?? "";
      },
      getFileCache: (file) => {
        if (!cacheReady && file.path === latePath) {
          return null;
        }
        return files.get(file.path)?.cache ?? null;
      },
      getObsidianVersion: () => "1.15.1",
    };

    const readinessPort: MetadataCacheReadinessPort = {
      getIndexingProgress: () => ({
        totalMarkdownFiles: files.size,
        indexedFiles: cacheReady ? files.size : files.size - 1,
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
      metadataIndexingTimeoutMs: 60,
      pluginVersion: "0.0.1",
      sessionFilePath,
      origin: "app://obsidian.md",
      referenceDate: "2026-12-09",
    });
    activeControllers.push(controller);

    expect(controller.prepare().allowed).toBe(true);
    await controller.start();
    await Promise.all(bufferedPromises);

    await waitForCondition(() => {
      const st = controller.getRuntimeStatus();
      return (
        st.snapshotFullyIndexed === true &&
        (st.bridgeMetrics?.snapshotsConfirmedCount ?? 0) >= 2 &&
        st.bridgeMetrics?.currentInFlight === 0 &&
        st.bridgeMetrics?.queueLength === 0
      );
    });

    // Give a brief settle tick to ensure NO trailing stale event sneaks out afterwards
    await new Promise((r) => setTimeout(r, 80));

    const finalStatus = controller.getRuntimeStatus();
    expect(resolvedFiredWhileInFlight).toBe(true);
    expect(finalStatus.metadataIndexingState).toBe("complete");
    expect(finalStatus.lastSnapshotIndexingState).toBe("complete");
    expect(finalStatus.snapshotFullyIndexed).toBe(true);
    // Strict single-message-in-flight preserved throughout!
    expect(finalStatus.bridgeMetrics?.maxObservedInFlight).toBe(1);
    // Stale lote-2 and lote-3 were explicitly invalidated!
    expect(finalStatus.staleBufferedEventsInvalidated).toBeGreaterThanOrEqual(2);

    const finalSnap = VaultSnapshotSchema.parse(
      (await httpGetJson(addr.port, "/snapshot", bridge.getConsumerToken()))
        .json,
    );
    const diag = bridge.getDiagnostics();

    // Proof that ZERO stale events were emitted AFTER the superseding reconciliation snapshot:
    // At most lote-1 (1 event before snapshot) was accepted, and final sequence equals the reconciliation snapshot!
    expect(diag.counters.eventsAccepted).toBeLessThanOrEqual(1);
    expect(finalSnap.sequence).toBe(finalStatus.bridgeMetrics?.sequence);

    // Proof that stale cached payloads (5 and 6) did NOT overwrite the fresh reconciled values (19 and 20)!
    expect(
      finalSnap.assessments.find((a) => a.notePath === stale2Path)?.grade,
    ).toBe(19);
    expect(
      finalSnap.assessments.find((a) => a.notePath === stale3Path)?.grade,
    ).toBe(20);
    expect(
      finalSnap.assessments.find((a) => a.notePath === latePath)?.grade,
    ).toBe(17.5);
  });

  it("invalidates remaining events in a multi-event drain batch when reconciliation is triggered between them", async () => {
    const tempRoot = createTempDir("academic-os-f05-mid-batch-");
    const sessionFilePath = join(tempRoot, "session", "producer-session.json");

    const bridge = createLocalBridgeServer({
      port: 0,
      heartbeatIntervalMs: 0,
      referenceDate: "2026-12-09",
      producerSessionFilePath: sessionFilePath,
    });
    activeServers.push(bridge);
    const addr = await bridge.start();

    const files = loadSyntheticVaultMap();
    const makeEntry = (p: string): VaultFileEntry => ({
      path: p,
      basename: p.split("/").pop()!.slice(0, -3),
      extension: "md",
      mtimeMs: 1765320001000,
    });

    const p1 = "gestão/batch-a 10%.md";
    const p2 = "gestão/batch-b 10%.md";
    const p3 = "gestão/batch-c 10%.md";
    const p4 = "gestão/batch-d 10%.md";

    let injected = false;
    let reconciledMidBatch = false;
    const promises: Array<Promise<boolean>> = [];

    const controller = new AcademicOsSyncController({
      vaultPort: {
        getVaultName: () => "academic-os-f05-midbatch-vault",
        getVaultBasePath: () => join(tempRoot, "vault"),
        getMarkdownFiles: () => [...files.values()].map((f) => f.entry),
        cachedRead: async (file) => {
          if (
            !injected &&
            file.path === "microeconomia/trabalho de grupo exemplo 40%.md"
          ) {
            injected = true;
            // Buffer 4 distinct notes during initial snapshot enumeration
            const e1 = makeEntry(p1);
            files.set(p1, {
              entry: e1,
              content: `---\ncadeira: gestão\ndata_avaliacao: 2027-01-21\npeso: 10%\nnota: 11\n---\n`,
              cache: {
                frontmatter: {
                  cadeira: "gestão",
                  data_avaliacao: "2027-01-21",
                  peso: "10%",
                  nota: 11,
                },
              },
            });
            promises.push(controller.handleVaultFileCreateOrModify(e1));

            for (const [path, staleGrade, day] of [
              [p2, 2, "22"],
              [p3, 3, "23"],
              [p4, 4, "24"],
            ] as const) {
              const e = makeEntry(path);
              const staleContent = `---\ncadeira: gestão\ndata_avaliacao: 2027-01-${day}\npeso: 10%\nnota: ${staleGrade}\n---\n`;
              const staleCache: CachedNoteMetadata = {
                frontmatter: {
                  cadeira: "gestão",
                  data_avaliacao: `2027-01-${day}`,
                  peso: "10%",
                  nota: staleGrade,
                },
              };
              files.set(path, {
                entry: e,
                content: staleContent,
                cache: staleCache,
              });
              promises.push(
                controller.handleMetadataChanged(e, staleContent, staleCache),
              );
            }
          }

          // When batch-a is read during drain, update live Vault for batch-b/c/d to 18/19/20
          // and request full snapshot reconciliation RIGHT BETWEEN batch-a and batch-b!
          if (!reconciledMidBatch && file.path === p1) {
            reconciledMidBatch = true;
            for (const [path, freshGrade, day] of [
              [p2, 18, "22"],
              [p3, 19, "23"],
              [p4, 20, "24"],
            ] as const) {
              files.set(path, {
                entry: makeEntry(path),
                content: `---\ncadeira: gestão\ndata_avaliacao: 2027-01-${day}\npeso: 10%\nnota: ${freshGrade}\n---\n`,
                cache: {
                  frontmatter: {
                    cadeira: "gestão",
                    data_avaliacao: `2027-01-${day}`,
                    peso: "10%",
                    nota: freshGrade,
                  },
                },
              });
            }
            void controller.requestReconciliation("mid_batch_reconcile");
          }

          return files.get(file.path)?.content ?? "";
        },
        getFileCache: (file) => files.get(file.path)?.cache ?? null,
        getObsidianVersion: () => "1.15.1",
      },
      pluginVersion: "0.0.1",
      sessionFilePath,
      origin: "app://obsidian.md",
      referenceDate: "2026-12-09",
    });
    activeControllers.push(controller);

    expect(controller.prepare().allowed).toBe(true);
    await controller.start();
    await Promise.all(promises);

    await waitForCondition(() => {
      const st = controller.getRuntimeStatus();
      return (
        (st.bridgeMetrics?.snapshotsConfirmedCount ?? 0) >= 2 &&
        st.bridgeMetrics?.currentInFlight === 0 &&
        st.bridgeMetrics?.queueLength === 0
      );
    });
    await new Promise((r) => setTimeout(r, 60));

    const st = controller.getRuntimeStatus();
    expect(reconciledMidBatch).toBe(true);
    expect(st.bridgeMetrics?.maxObservedInFlight).toBe(1);
    // All 3 remaining stale items (batch-b, batch-c, batch-d) were invalidated!
    expect(st.staleBufferedEventsInvalidated).toBeGreaterThanOrEqual(3);

    const snap = VaultSnapshotSchema.parse(
      (await httpGetJson(addr.port, "/snapshot", bridge.getConsumerToken()))
        .json,
    );
    // None of batch-b/c/d were transmitted after the superseding snapshot
    expect(bridge.getDiagnostics().counters.eventsAccepted).toBeLessThanOrEqual(
      1,
    );
    expect(snap.assessments.find((a) => a.notePath === p2)?.grade).toBe(18);
    expect(snap.assessments.find((a) => a.notePath === p3)?.grade).toBe(19);
    expect(snap.assessments.find((a) => a.notePath === p4)?.grade).toBe(20);
  });
});

describe("Mission 006.1.2 (F-06) — Fail-Closed MetadataCache Progress Reading", () => {
  it("never interprets getIndexingProgress() exceptions at startup as 0/0 complete, logs explicit diagnostic, times out to partial, and recovers when reading succeeds", async () => {
    vi.useFakeTimers();
    let shouldThrow = true;
    let triggerResolved: (() => void) | undefined;
    let lateResolvedCalls = 0;
    const logger = new PluginLogger();

    const port: MetadataCacheReadinessPort = {
      getIndexingProgress: () => {
        if (shouldThrow) {
          throw new Error("Simulated MetadataCache startup read failure");
        }
        return { totalMarkdownFiles: 19, indexedFiles: 19 };
      },
      subscribeResolved: (cb) => {
        triggerResolved = cb;
        return () => {
          triggerResolved = undefined;
        };
      },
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

    // Fail-closed: MUST stay "pending" (NEVER falsely "complete"!)
    expect(monitor.getState()).toBe("pending");
    const snapDuringError = monitor.getSnapshot();
    expect(snapDuringError.indexedFiles).toBeNull();
    expect(snapDuringError.totalMarkdownFiles).toBeNull();
    expect(snapDuringError.progressReadErrorCount).toBeGreaterThanOrEqual(1);
    expect(snapDuringError.lastProgressError).toBe(
      "Simulated MetadataCache startup read failure",
    );
    expect(
      logger
        .getEntries()
        .some((e) => e.event === "metadata_cache.progress_read_failed"),
    ).toBe(true);

    // Timeout at 1,500ms moves conservatively to "partial" (still NOT "complete")
    await vi.advanceTimersByTimeAsync(1_500);
    const waitResult = await waitPromise;
    expect(waitResult.state).toBe("partial");
    expect(waitResult.aborted).toBe(false);
    expect(waitResult.indexedFiles).toBeNull();
    expect(waitResult.totalMarkdownFiles).toBeNull();
    expect(waitResult.lastProgressError).toBe(
      "Simulated MetadataCache startup read failure",
    );
    expect(monitor.getState()).toBe("partial");
    expect(lateResolvedCalls).toBe(0);

    // Recovery: reading works again + `resolved` fires -> partial -> complete + onLateResolved
    shouldThrow = false;
    triggerResolved?.();
    expect(monitor.getState()).toBe("complete");
    expect(monitor.getSnapshot().indexedFiles).toBe(19);
    expect(monitor.getSnapshot().totalMarkdownFiles).toBe(19);
    expect(monitor.getSnapshot().lastProgressError).toBeNull();
    expect(lateResolvedCalls).toBe(1);

    monitor.dispose();
  });

  it("stays conservative when getIndexingProgress() throws or returns invalid counts during 'resolved', then recovers end-to-end with real Bridge once reading succeeds", async () => {
    const tempRoot = createTempDir("academic-os-f06-resolved-err-");
    const sessionFilePath = join(tempRoot, "session", "producer-session.json");

    const bridge = createLocalBridgeServer({
      port: 0,
      heartbeatIntervalMs: 0,
      referenceDate: "2026-12-09",
      producerSessionFilePath: sessionFilePath,
    });
    activeServers.push(bridge);
    await bridge.start();

    const files = loadSyntheticVaultMap();
    let mode: "incomplete" | "throw_on_resolved" | "invalid_counts" | "healthy" =
      "incomplete";
    let triggerResolved: (() => void) | undefined;

    const controller = new AcademicOsSyncController({
      vaultPort: {
        getVaultName: () => "academic-os-f06-vault",
        getVaultBasePath: () => join(tempRoot, "vault"),
        getMarkdownFiles: () => [...files.values()].map((f) => f.entry),
        cachedRead: async (file) => files.get(file.path)?.content ?? "",
        getFileCache: (file) => files.get(file.path)?.cache ?? null,
        getObsidianVersion: () => "1.15.1",
      },
      metadataReadinessPort: {
        getIndexingProgress: () => {
          if (mode === "throw_on_resolved") {
            throw new Error("Simulated MetadataCache read failure on resolved");
          }
          if (mode === "invalid_counts") {
            return { totalMarkdownFiles: -1, indexedFiles: Number.NaN };
          }
          if (mode === "incomplete") {
            return {
              totalMarkdownFiles: files.size,
              indexedFiles: files.size - 2,
            };
          }
          return { totalMarkdownFiles: files.size, indexedFiles: files.size };
        },
        subscribeResolved: (cb) => {
          triggerResolved = cb;
          return () => {
            triggerResolved = undefined;
          };
        },
      },
      metadataIndexingTimeoutMs: 80,
      pluginVersion: "0.0.1",
      sessionFilePath,
      origin: "app://obsidian.md",
      referenceDate: "2026-12-09",
    });
    activeControllers.push(controller);

    const startPromise = controller.start();

    // 1. Before timeout: fire `resolved` while getIndexingProgress() THROWS -> MUST NOT complete!
    mode = "throw_on_resolved";
    triggerResolved?.();
    expect(controller.getRuntimeStatus().metadataIndexingState).toBe("pending");
    expect(
      controller.getRuntimeStatus().metadataProgressReadErrorCount,
    ).toBeGreaterThanOrEqual(1);
    expect(
      controller
        .getLogger()
        .getEntries()
        .some((e) => e.event === "metadata_cache.resolved_progress_read_failed"),
    ).toBe(true);

    // 2. Let timeout expire -> starts in explicit "partial" state (snapshotFullyIndexed === false)
    await startPromise;
    const afterTimeout = controller.getRuntimeStatus();
    expect(afterTimeout.metadataIndexingState).toBe("partial");
    expect(afterTimeout.lastSnapshotIndexingState).toBe("partial");
    expect(afterTimeout.snapshotFullyIndexed).toBe(false);
    expect(afterTimeout.bridgeMetrics?.snapshotsConfirmedCount).toBe(1);

    // 3. Fire `resolved` while returning invalid counts (-1, NaN) -> MUST stay "partial"!
    mode = "invalid_counts";
    triggerResolved?.();
    expect(controller.getRuntimeStatus().metadataIndexingState).toBe("partial");
    expect(controller.getRuntimeStatus().snapshotFullyIndexed).toBe(false);

    // 4. Reading recovers and `resolved` fires -> transitions "partial" -> "complete" and reconciles!
    mode = "healthy";
    triggerResolved?.();

    await waitForCondition(() => {
      const st = controller.getRuntimeStatus();
      return (
        st.metadataIndexingState === "complete" &&
        st.snapshotFullyIndexed === true &&
        (st.bridgeMetrics?.snapshotsConfirmedCount ?? 0) >= 2
      );
    });

    const recovered = controller.getRuntimeStatus();
    expect(recovered.lastSnapshotIndexingState).toBe("complete");
    expect(recovered.lastMetadataProgressError).toBeNull();
    expect(recovered.bridgeMetrics?.maxObservedInFlight).toBe(1);
  });
});

describe("Mission 006.1.3 (F-07) — Metadata Progress Bounds Validation (indexedFiles <= totalMarkdownFiles)", () => {
  it("rejects impossible bounds (indexedFiles > totalMarkdownFiles) at startup as fail-closed, times out to partial, and recovers when valid counts arrive", async () => {
    vi.useFakeTimers();
    let counts = { totalMarkdownFiles: 20, indexedFiles: 25 };
    let triggerResolved: (() => void) | undefined;
    let lateResolvedCalls = 0;
    const logger = new PluginLogger();

    const monitor = new MetadataIndexingMonitor({
      port: {
        getIndexingProgress: () => counts,
        subscribeResolved: (cb) => {
          triggerResolved = cb;
          return () => {
            triggerResolved = undefined;
          };
        },
      },
      logger,
      timeoutMs: 1_500,
      onLateResolved: () => {
        lateResolvedCalls += 1;
      },
    });

    const waitPromise = monitor.waitForInitialIndexing();

    // Must NEVER mark complete when indexedFiles (25) > totalMarkdownFiles (20)!
    expect(monitor.getState()).toBe("pending");
    const snap = monitor.getSnapshot();
    expect(snap.indexedFiles).toBeNull();
    expect(snap.totalMarkdownFiles).toBeNull();
    expect(snap.progressReadErrorCount).toBeGreaterThanOrEqual(1);
    expect(snap.lastProgressError).toMatch(/impossible bounds/i);
    expect(
      logger
        .getEntries()
        .some(
          (e) =>
            e.event === "metadata_cache.progress_read_failed" &&
            /impossible bounds/i.test(e.message),
        ),
    ).toBe(true);

    // Timeout transitions conservatively to "partial" (still NOT "complete")
    await vi.advanceTimersByTimeAsync(1_500);
    const waitResult = await waitPromise;
    expect(waitResult.state).toBe("partial");
    expect(waitResult.aborted).toBe(false);
    expect(waitResult.indexedFiles).toBeNull();
    expect(waitResult.totalMarkdownFiles).toBeNull();
    expect(waitResult.lastProgressError).toMatch(/impossible bounds/i);
    expect(lateResolvedCalls).toBe(0);

    // Recovery once valid bounds arrive on `resolved`
    counts = { totalMarkdownFiles: 20, indexedFiles: 20 };
    triggerResolved?.();
    expect(monitor.getState()).toBe("complete");
    expect(monitor.getSnapshot().indexedFiles).toBe(20);
    expect(monitor.getSnapshot().totalMarkdownFiles).toBe(20);
    expect(monitor.getSnapshot().lastProgressError).toBeNull();
    expect(lateResolvedCalls).toBe(1);

    monitor.dispose();
  });

  it("rejects impossible bounds (25/20 and 3/0) during 'resolved' events and reconciles end-to-end with real Bridge once valid bounds return", async () => {
    const tempRoot = createTempDir("academic-os-f07-bounds-");
    const sessionFilePath = join(tempRoot, "session", "producer-session.json");

    const bridge = createLocalBridgeServer({
      port: 0,
      heartbeatIntervalMs: 0,
      referenceDate: "2026-12-09",
      producerSessionFilePath: sessionFilePath,
    });
    activeServers.push(bridge);
    await bridge.start();

    const files = loadSyntheticVaultMap();
    let counts = { totalMarkdownFiles: files.size, indexedFiles: files.size - 3 };
    let triggerResolved: (() => void) | undefined;

    const controller = new AcademicOsSyncController({
      vaultPort: {
        getVaultName: () => "academic-os-f07-vault",
        getVaultBasePath: () => join(tempRoot, "vault"),
        getMarkdownFiles: () => [...files.values()].map((f) => f.entry),
        cachedRead: async (file) => files.get(file.path)?.content ?? "",
        getFileCache: (file) => files.get(file.path)?.cache ?? null,
        getObsidianVersion: () => "1.15.1",
      },
      metadataReadinessPort: {
        getIndexingProgress: () => counts,
        subscribeResolved: (cb) => {
          triggerResolved = cb;
          return () => {
            triggerResolved = undefined;
          };
        },
      },
      metadataIndexingTimeoutMs: 80,
      pluginVersion: "0.0.1",
      sessionFilePath,
      origin: "app://obsidian.md",
      referenceDate: "2026-12-09",
    });
    activeControllers.push(controller);

    const startPromise = controller.start();

    // 1. Before timeout: `resolved` fires with impossible 25/20 -> MUST stay "pending"
    counts = { totalMarkdownFiles: 20, indexedFiles: 25 };
    triggerResolved?.();
    expect(controller.getRuntimeStatus().metadataIndexingState).toBe("pending");
    expect(
      controller.getRuntimeStatus().lastMetadataProgressError,
    ).toMatch(/impossible bounds/i);
    expect(
      controller
        .getLogger()
        .getEntries()
        .some((e) => e.event === "metadata_cache.resolved_progress_read_failed"),
    ).toBe(true);

    // 2. Timeout fires -> enters explicit "partial" state (snapshotFullyIndexed === false)
    await startPromise;
    expect(controller.getRuntimeStatus().metadataIndexingState).toBe("partial");
    expect(controller.getRuntimeStatus().lastSnapshotIndexingState).toBe(
      "partial",
    );
    expect(controller.getRuntimeStatus().snapshotFullyIndexed).toBe(false);

    // 3. `resolved` fires with impossible 3/0 -> MUST remain "partial"
    counts = { totalMarkdownFiles: 0, indexedFiles: 3 };
    triggerResolved?.();
    expect(controller.getRuntimeStatus().metadataIndexingState).toBe("partial");
    expect(controller.getRuntimeStatus().snapshotFullyIndexed).toBe(false);

    // 4. Valid counts return + `resolved` fires -> transitions "partial" -> "complete" and reconciles!
    counts = { totalMarkdownFiles: files.size, indexedFiles: files.size };
    triggerResolved?.();

    await waitForCondition(() => {
      const st = controller.getRuntimeStatus();
      return (
        st.metadataIndexingState === "complete" &&
        st.snapshotFullyIndexed === true &&
        (st.bridgeMetrics?.snapshotsConfirmedCount ?? 0) >= 2
      );
    });

    const finalSt = controller.getRuntimeStatus();
    expect(finalSt.lastSnapshotIndexingState).toBe("complete");
    expect(finalSt.lastMetadataProgressError).toBeNull();
    expect(finalSt.bridgeMetrics?.maxObservedInFlight).toBe(1);
  });
});
