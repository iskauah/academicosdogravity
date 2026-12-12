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
import { afterEach, describe, expect, it } from "vitest";
import {
  AcademicOsSyncController,
  type CachedNoteMetadata,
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

/**
 * Controllable synthetic Vault harness that lets tests pause/intercept `cachedRead`
 * mid-enumeration so concurrent create/modify/rename/delete events can be injected
 * deterministically during initial snapshot construction and transmission.
 */
class ControllableVaultHarness {
  readonly #files = new Map<
    string,
    { entry: VaultFileEntry; content: string; cache: CachedNoteMetadata | null }
  >();
  readonly #basePath: string;
  readonly #vaultName: string;
  onCachedRead: ((file: VaultFileEntry, readIndex: number) => Promise<void> | void) | undefined;
  #readCounter = 0;

  constructor(vaultName: string, basePath: string) {
    this.#vaultName = vaultName;
    this.#basePath = basePath;
    this.#loadFromFixtures(TEST_VAULT_FIXTURE_DIR);
  }

  #loadFromFixtures(rootDir: string, currentDir = rootDir): void {
    for (const item of readdirSync(currentDir, { withFileTypes: true }).sort(
      (a, b) => a.name.localeCompare(b.name),
    )) {
      const full = join(currentDir, item.name);
      if (item.isDirectory()) {
        this.#loadFromFixtures(rootDir, full);
      } else if (item.isFile() && item.name.toLowerCase().endsWith(".md")) {
        const relPath = relative(rootDir, full).replaceAll("\\", "/");
        this.putFile(relPath, readFileSync(full, "utf8"));
      }
    }
  }

  putFile(
    notePath: string,
    content: string,
    mtimeMs = 1765320000000,
  ): { readonly entry: VaultFileEntry; readonly cache: CachedNoteMetadata | null } {
    const fileName = notePath.split("/").pop() ?? notePath;
    const basename = fileName.endsWith(".md") ? fileName.slice(0, -3) : fileName;
    const parsed = parseMarkdownFrontmatter(content, notePath);
    const cache: CachedNoteMetadata | null = parsed.hasFrontmatter
      ? {
          frontmatter: {
            position: { start: { line: 0 }, end: { line: 4 } },
            ...parsed.properties,
          },
        }
      : { tags: [] };

    const entry: VaultFileEntry = {
      path: notePath,
      basename,
      extension: "md",
      mtimeMs,
    };
    this.#files.set(notePath, { entry, content, cache });
    return { entry, cache };
  }

  renameFile(oldPath: string, newPath: string): VaultFileEntry {
    const existing = this.#files.get(oldPath);
    if (existing === undefined) {
      throw new Error(`Missing synthetic file "${oldPath}"`);
    }
    this.#files.delete(oldPath);
    const fileName = newPath.split("/").pop() ?? newPath;
    const basename = fileName.endsWith(".md") ? fileName.slice(0, -3) : fileName;
    const entry: VaultFileEntry = {
      ...existing.entry,
      path: newPath,
      basename,
      mtimeMs: existing.entry.mtimeMs + 1000,
    };
    this.#files.set(newPath, {
      entry,
      content: existing.content,
      cache: existing.cache,
    });
    return entry;
  }

  deleteFile(notePath: string): void {
    this.#files.delete(notePath);
  }

  toReadOnlyPort(): ReadOnlyObsidianVaultPort {
    return {
      getVaultName: () => this.#vaultName,
      getVaultBasePath: () => this.#basePath,
      getMarkdownFiles: () =>
        [...this.#files.values()].map((item) => item.entry),
      cachedRead: async (file) => {
        const idx = ++this.#readCounter;
        if (this.onCachedRead !== undefined) {
          await this.onCachedRead(file, idx);
        }
        const found = this.#files.get(file.path);
        if (found === undefined) {
          throw new Error(`Markdown file "${file.path}" is no longer available`);
        }
        return found.content;
      },
      getFileCache: (file) => this.#files.get(file.path)?.cache ?? null,
      getObsidianVersion: () => "1.15.1",
    };
  }
}

afterEach(async () => {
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

describe("Mission 006.1 (F-01) — Captura e Drenagem de Alterações Durante Sincronização Inicial", () => {
  it("captures create, post-read modify, delete, and repeated edits during initial enumeration and drains them strictly AFTER initial snapshot confirmation", async () => {
    const tempRoot = createTempDir("academic-os-f01-basic-");
    const sessionFilePath = join(tempRoot, "session", "producer-session.json");

    const bridge = createLocalBridgeServer({
      port: 0,
      heartbeatIntervalMs: 0,
      referenceDate: "2026-12-09",
      producerSessionFilePath: sessionFilePath,
    });
    activeServers.push(bridge);
    const address = await bridge.start();

    const harness = new ControllableVaultHarness(
      "academic-os-f01-vault",
      join(tempRoot, "vault"),
    );

    const controller = new AcademicOsSyncController({
      vaultPort: harness.toReadOnlyPort(),
      pluginVersion: "0.0.1",
      sessionFilePath,
      origin: "app://obsidian.md",
      referenceDate: "2026-12-09",
      metadataDebounceMs: 50,
    });
    activeControllers.push(controller);

    // 1. Simulate main.ts: prepare() runs BEFORE listeners & start()
    expect(controller.prepare().allowed).toBe(true);

    const bufferedPromises: Array<Promise<boolean>> = [];
    let injectedConcurrentEdits = false;
    let eventsSentBeforeSnapshotConfirmed = 0;

    // 2. Inject concurrent changes RIGHT IN THE MIDDLE of initial snapshot enumeration!
    harness.onCachedRead = (file) => {
      // Wait until "gestão/frequência exemplo 50%.md" has ALREADY been enumerated/read
      if (
        !injectedConcurrentEdits &&
        file.path === "microeconomia/trabalho de grupo exemplo 40%.md"
      ) {
        injectedConcurrentEdits = true;
        // Confirm zero incremental events were transmitted before snapshot confirmation
        eventsSentBeforeSnapshotConfirmed =
          bridge.getDiagnostics().counters.eventsAccepted;

        // (a) Create a new assessment note DURING initial enumeration
        const created = harness.putFile(
          "gestão/avaliação criada durante sync 20%.md",
          `---\ncadeira: gestão\ndata_avaliacao: 2027-01-21\npeso: 20%\nnota:\n---\n# Nova\n`,
        );
        bufferedPromises.push(
          controller.handleVaultFileCreateOrModify(created.entry),
        );

        // (b) Multiple consecutive edits to the same newly created note (must coalesce!)
        const edit2 = harness.putFile(
          "gestão/avaliação criada durante sync 20%.md",
          `---\ncadeira: gestão\ndata_avaliacao: 2027-01-21\npeso: 20%\nnota: 14\n---\n# Edit 2\n`,
        );
        bufferedPromises.push(
          controller.handleVaultFileCreateOrModify(edit2.entry),
        );
        const edit3 = harness.putFile(
          "gestão/avaliação criada durante sync 20%.md",
          `---\ncadeira: gestão\ndata_avaliacao: 2027-01-21\npeso: 20%\nnota: 18.5\n---\n# Edit 3 final\n`,
        );
        bufferedPromises.push(
          controller.handleMetadataChanged(
            edit3.entry,
            undefined,
            edit3.cache,
          ),
        );

        // (c) Modify a note ALREADY read earlier in the snapshot ("gestão/frequência exemplo 50%.md")
        const modExisting = harness.putFile(
          "gestão/frequência exemplo 50%.md",
          `---\ncadeira: gestão\ndata_avaliacao: 2026-12-18\npeso: 50%\nnota: 17\n---\n# Modificada antes da confirmação\n`,
        );
        bufferedPromises.push(
          controller.handleMetadataChanged(
            modExisting.entry,
            undefined,
            modExisting.cache,
          ),
        );

        // (d) Delete a note ALREADY read earlier ("contabilidade financeira i/2.ª frequência exemplo 60%.md")
        harness.deleteFile(
          "contabilidade financeira i/2.ª frequência exemplo 60%.md",
        );
        bufferedPromises.push(
          controller.handleVaultFileDeleted(
            "contabilidade financeira i/2.ª frequência exemplo 60%.md",
          ),
        );
      }
    };

    await controller.start();
    const outcomes = await Promise.all(bufferedPromises);

    expect(injectedConcurrentEdits).toBe(true);
    expect(eventsSentBeforeSnapshotConfirmed).toBe(0);
    expect(outcomes.every((ok) => ok === true)).toBe(true);

    // Wait for idle drain
    await waitForCondition(() => {
      const st = controller.getRuntimeStatus();
      return (
        st.pendingBufferLength === 0 &&
        st.bridgeMetrics?.queueLength === 0 &&
        st.bridgeMetrics?.currentInFlight === 0
      );
    });

    const runtimeStatus = controller.getRuntimeStatus();
    expect(runtimeStatus.totalBufferedEventsCaptured).toBe(5);
    expect(runtimeStatus.bridgeMetrics?.maxObservedInFlight).toBe(1);
    // Repeated 3 edits on the created file must coalesce into 1 upsert + 1 modify + 1 delete = 3 events!
    expect(runtimeStatus.bridgeMetrics?.eventsConfirmedCount).toBe(3);

    const httpSnap = VaultSnapshotSchema.parse(
      (await httpGetJson(address.port, "/snapshot", bridge.getConsumerToken()))
        .json,
    );
    // 10 initial + 1 created - 1 deleted = 10 assessments
    expect(httpSnap.assessments).toHaveLength(10);
    expect(
      httpSnap.assessments.find(
        (a) => a.notePath === "gestão/avaliação criada durante sync 20%.md",
      )?.grade,
    ).toBe(18.5);
    expect(
      httpSnap.assessments.find(
        (a) => a.notePath === "gestão/frequência exemplo 50%.md",
      )?.grade,
    ).toBe(17);
    expect(
      httpSnap.assessments.some(
        (a) =>
          a.notePath ===
          "contabilidade financeira i/2.ª frequência exemplo 60%.md",
      ),
    ).toBe(false);
  });

  it("handles same-folder rename during sync incrementally and escalates ambiguous/interleaved rename sequences to full snapshot reconciliation", async () => {
    // Part A: clean same-folder rename during initial sync
    const tempRootA = createTempDir("academic-os-f01-rename-clean-");
    const sessionPathA = join(tempRootA, "session", "producer-session.json");
    const bridgeA = createLocalBridgeServer({
      port: 0,
      heartbeatIntervalMs: 0,
      referenceDate: "2026-12-09",
      producerSessionFilePath: sessionPathA,
    });
    activeServers.push(bridgeA);
    const addrA = await bridgeA.start();

    const harnessA = new ControllableVaultHarness(
      "academic-os-f01-rename-a",
      join(tempRootA, "vault"),
    );
    const ctrlA = new AcademicOsSyncController({
      vaultPort: harnessA.toReadOnlyPort(),
      pluginVersion: "0.0.1",
      sessionFilePath: sessionPathA,
      origin: "app://obsidian.md",
      referenceDate: "2026-12-09",
    });
    activeControllers.push(ctrlA);
    expect(ctrlA.prepare().allowed).toBe(true);

    let renamePromiseA: Promise<boolean> | undefined;
    harnessA.onCachedRead = (file) => {
      if (
        renamePromiseA === undefined &&
        file.path === "microeconomia/trabalho de grupo exemplo 40%.md"
      ) {
        const renamed = harnessA.renameFile(
          "gestão/frequência exemplo 50%.md",
          "gestão/frequência renomeada durante sync 50%.md",
        );
        renamePromiseA = ctrlA.handleVaultFileRenamed(
          renamed,
          "gestão/frequência exemplo 50%.md",
        );
      }
    };

    await ctrlA.start();
    expect(await renamePromiseA).toBe(true);
    const snapA = VaultSnapshotSchema.parse(
      (await httpGetJson(addrA.port, "/snapshot", bridgeA.getConsumerToken()))
        .json,
    );
    expect(
      snapA.assessments.some(
        (a) => a.notePath === "gestão/frequência renomeada durante sync 50%.md",
      ),
    ).toBe(true);
    expect(
      snapA.assessments.some(
        (a) => a.notePath === "gestão/frequência exemplo 50%.md",
      ),
    ).toBe(false);

    // Part B: ambiguous sequence (rename + chained rename + mid-read deletion) -> full snapshot reconciliation!
    const tempRootB = createTempDir("academic-os-f01-rename-ambig-");
    const sessionPathB = join(tempRootB, "session", "producer-session.json");
    const bridgeB = createLocalBridgeServer({
      port: 0,
      heartbeatIntervalMs: 0,
      referenceDate: "2026-12-09",
      producerSessionFilePath: sessionPathB,
    });
    activeServers.push(bridgeB);
    const addrB = await bridgeB.start();

    const harnessB = new ControllableVaultHarness(
      "academic-os-f01-rename-b",
      join(tempRootB, "vault"),
    );
    const ctrlB = new AcademicOsSyncController({
      vaultPort: harnessB.toReadOnlyPort(),
      pluginVersion: "0.0.1",
      sessionFilePath: sessionPathB,
      origin: "app://obsidian.md",
      referenceDate: "2026-12-09",
    });
    activeControllers.push(ctrlB);
    expect(ctrlB.prepare().allowed).toBe(true);

    const ambigPromises: Array<Promise<boolean>> = [];
    let triggeredB = false;
    harnessB.onCachedRead = (file) => {
      if (
        !triggeredB &&
        file.path === "contabilidade financeira i/1.ª frequência exemplo 40%.md"
      ) {
        triggeredB = true;
        // Chained rename A -> B -> C + delete a file not yet read (triggers read drift too!)
        const step1 = harnessB.renameFile(
          "gestão/frequência exemplo 50%.md",
          "gestão/temp-nome 50%.md",
        );
        ambigPromises.push(
          ctrlB.handleVaultFileRenamed(step1, "gestão/frequência exemplo 50%.md"),
        );
        const step2 = harnessB.renameFile(
          "gestão/temp-nome 50%.md",
          "gestão/nome-final-reconciliado 50%.md",
        );
        ambigPromises.push(
          ctrlB.handleVaultFileRenamed(step2, "gestão/temp-nome 50%.md"),
        );
        // Delete a file BEFORE cachedRead reaches it -> forces concurrent read drift without crash!
        harnessB.deleteFile("microeconomia/trabalho de grupo exemplo 40%.md");
        ambigPromises.push(
          ctrlB.handleVaultFileDeleted(
            "microeconomia/trabalho de grupo exemplo 40%.md",
          ),
        );
      }
    };

    await ctrlB.start();
    await Promise.all(ambigPromises);

    await waitForCondition(() => {
      const st = ctrlB.getRuntimeStatus();
      return (
        st.bufferReconciliationsTriggered >= 1 &&
        (st.bridgeMetrics?.snapshotsConfirmedCount ?? 0) >= 2 &&
        st.pendingBufferLength === 0
      );
    });

    const snapB = VaultSnapshotSchema.parse(
      (await httpGetJson(addrB.port, "/snapshot", bridgeB.getConsumerToken()))
        .json,
    );
    expect(snapB.assessments).toHaveLength(9);
    expect(
      snapB.assessments.some(
        (a) => a.notePath === "gestão/nome-final-reconciliado 50%.md",
      ),
    ).toBe(true);
    expect(
      snapB.assessments.some(
        (a) => a.notePath === "microeconomia/trabalho de grupo exemplo 40%.md",
      ),
    ).toBe(false);
    expect(ctrlB.getRuntimeStatus().bridgeMetrics?.maxObservedInFlight).toBe(1);
  });

  it("recovers exact Vault state when Bridge disconnects mid-drain of buffered startup events", async () => {
    const tempRoot = createTempDir("academic-os-f01-disconnect-drain-");
    const sessionFilePath = join(tempRoot, "session", "producer-session.json");

    const bridge1 = createLocalBridgeServer({
      port: 0,
      heartbeatIntervalMs: 0,
      referenceDate: "2026-12-09",
      producerSessionFilePath: sessionFilePath,
    });
    activeServers.push(bridge1);
    await bridge1.start();

    const harness = new ControllableVaultHarness(
      "academic-os-f01-drain-drop",
      join(tempRoot, "vault"),
    );
    const controller = new AcademicOsSyncController({
      vaultPort: harness.toReadOnlyPort(),
      pluginVersion: "0.0.1",
      sessionFilePath,
      origin: "app://obsidian.md",
      referenceDate: "2026-12-09",
      reconnectBaseDelayMs: 50,
      reconnectMaxDelayMs: 100,
    });
    activeControllers.push(controller);
    expect(controller.prepare().allowed).toBe(true);

    // Queue 3 buffered creations during initial snapshot enumeration
    let injected = false;
    let disconnectTriggered = false;
    const drainPromises: Array<Promise<boolean>> = [];

    harness.onCachedRead = async (file) => {
      if (
        !injected &&
        file.path === "microeconomia/trabalho de grupo exemplo 40%.md"
      ) {
        injected = true;
        for (const idx of [1, 2, 3]) {
          const notePath = `gestão/nota-buffer-${idx} 10%.md`;
          const created = harness.putFile(
            notePath,
            `---\ncadeira: gestão\ndata_avaliacao: 2027-01-2${idx}\npeso: 10%\nnota: ${10 + idx}\n---\n# Buffer ${idx}\n`,
          );
          drainPromises.push(
            controller.handleMetadataChanged(
              created.entry,
              undefined,
              created.cache,
            ),
          );
        }
      } else if (
        injected &&
        !disconnectTriggered &&
        file.path === "gestão/nota-buffer-2 10%.md"
      ) {
        // Drop Bridge #1 RIGHT IN THE MIDDLE OF BUFFER DRAIN!
        disconnectTriggered = true;
        await bridge1.stop();
      }
    };

    await controller.start();

    // If drain happened faster than cachedRead hook (because cacheOverride bypassed cachedRead),
    // simulate mid-drain disconnect immediately after first buffered event or right after start
    if (!disconnectTriggered) {
      await bridge1.stop();
      disconnectTriggered = true;
    }

    await Promise.all(drainPromises);

    // Add a 4th note while disconnected, then start Bridge #2 -> reconnect reconciles ALL 4 notes!
    harness.putFile(
      "gestão/nota-pos-queda 10%.md",
      `---\ncadeira: gestão\ndata_avaliacao: 2027-01-28\npeso: 10%\nnota: 19\n---\n# Pós queda\n`,
    );

    const bridge2 = createLocalBridgeServer({
      port: 0,
      heartbeatIntervalMs: 0,
      referenceDate: "2026-12-09",
      producerSessionFilePath: sessionFilePath,
    });
    activeServers.push(bridge2);
    const addr2 = await bridge2.start();

    await waitForCondition(() => {
      const m = controller.getRuntimeStatus().bridgeMetrics;
      return (
        m !== null &&
        m.state === "connected" &&
        m.snapshotConfirmed &&
        m.connectedPort === addr2.port
      );
    }, 5_000);

    const recoveredSnap = VaultSnapshotSchema.parse(
      (await httpGetJson(addr2.port, "/snapshot", bridge2.getConsumerToken()))
        .json,
    );
    // 10 initial + 3 buffered + 1 post-disconnect = 14 assessments
    expect(recoveredSnap.assessments).toHaveLength(14);
    for (const expectedPath of [
      "gestão/nota-buffer-1 10%.md",
      "gestão/nota-buffer-2 10%.md",
      "gestão/nota-buffer-3 10%.md",
      "gestão/nota-pos-queda 10%.md",
    ]) {
      expect(
        recoveredSnap.assessments.some((a) => a.notePath === expectedPath),
      ).toBe(true);
    }
    expect(controller.getRuntimeStatus().bridgeMetrics?.maxObservedInFlight).toBe(
      1,
    );
  });
});
