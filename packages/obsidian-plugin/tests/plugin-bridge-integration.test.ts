import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  BridgeStatusSchema,
  VaultSnapshotSchema,
} from "@academic-os/contracts";
import { parseMarkdownFrontmatter } from "@academic-os/domain";
import {
  createLocalBridgeServer,
  type BridgeLogEntry,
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
          const text = Buffer.concat(chunks).toString("utf8");
          resolvePromise({
            statusCode: res.statusCode ?? 0,
            json: JSON.parse(text),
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
  intervalMs = 20,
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
 * In-memory synthetic Obsidian Vault & MetadataCache simulator loaded from fixtures/test-vault.
 * Allows simulating external OS edits (create/modify/rename/delete) without touching fixture files on disk.
 */
class SyntheticObsidianVaultHarness {
  readonly #files = new Map<
    string,
    { entry: VaultFileEntry; content: string; cache: CachedNoteMetadata | null }
  >();
  readonly #basePath: string;
  readonly #vaultName: string;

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
        const content = readFileSync(full, "utf8");
        this.putExternalFile(relPath, content);
      }
    }
  }

  putExternalFile(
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
      : null;

    const entry: VaultFileEntry = {
      path: notePath,
      basename,
      extension: "md",
      mtimeMs,
    };
    this.#files.set(notePath, { entry, content, cache });
    return { entry, cache };
  }

  renameExternalFile(oldPath: string, newPath: string): VaultFileEntry {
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

  deleteExternalFile(notePath: string): void {
    this.#files.delete(notePath);
  }

  toReadOnlyPort(): ReadOnlyObsidianVaultPort {
    return {
      getVaultName: () => this.#vaultName,
      getVaultBasePath: () => this.#basePath,
      getMarkdownFiles: () =>
        [...this.#files.values()].map((item) => item.entry),
      cachedRead: async (file) => {
        const found = this.#files.get(file.path);
        if (found === undefined) {
          throw new Error(`File "${file.path}" not found`);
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

describe("Mission 006 — Real Plugin <-> Local Bridge Integration (Tests #5–#11, #13)", () => {
  it("authenticates via NTFS-protected session file with Origin app://obsidian.md, sends initial 6-course snapshot, and keeps 1 message in flight under burst (Tests #5, #6, #7, #8, #9, #13)", async () => {
    const tempRoot = createTempDir("academic-os-e2e-int-");
    const sessionFilePath = join(tempRoot, "session", "producer-session.json");
    const fakeVaultPath = join(tempRoot, "synthetic-test-vault");
    const bridgeLogs: BridgeLogEntry[] = [];

    const bridge = createLocalBridgeServer({
      port: 0,
      heartbeatIntervalMs: 0,
      referenceDate: "2026-12-09",
      producerSessionFilePath: sessionFilePath,
      logSink: { write: (entry) => bridgeLogs.push(entry) },
    });
    activeServers.push(bridge);
    const address = await bridge.start();

    const harness = new SyntheticObsidianVaultHarness(
      "academic-os-test-vault",
      fakeVaultPath,
    );
    const controller = new AcademicOsSyncController({
      vaultPort: harness.toReadOnlyPort(),
      pluginVersion: "0.0.1",
      sessionFilePath,
      origin: "app://obsidian.md",
      referenceDate: "2026-12-09",
      metadataDebounceMs: 0,
      reconnectBaseDelayMs: 50,
    });
    activeControllers.push(controller);

    const safety = await controller.start();
    expect(safety.allowed).toBe(true);

    // 1. Verify handshake & initial snapshot confirmed by real Bridge
    const status0 = controller.getRuntimeStatus();
    expect(status0.bridgeMetrics?.handshaked).toBe(true);
    expect(status0.bridgeMetrics?.snapshotConfirmed).toBe(true);
    expect(status0.bridgeMetrics?.observedOrigin).toBe("app://obsidian.md");
    expect(status0.lastSnapshotMetadataCacheHits).toBeGreaterThanOrEqual(16);
    expect(status0.lastSnapshotRawFallbackHits).toBe(0);

    // Bridge observed real Origin: app://obsidian.md on authenticated producer WS
    expect(
      bridgeLogs.some(
        (entry) =>
          entry.event === "ws.handshake_accepted" &&
          entry.context?.["authenticatedRole"] === "producer" &&
          entry.context?.["clientKind"] === "obsidian-plugin" &&
          entry.context?.["origin"] === "app://obsidian.md",
      ),
    ).toBe(true);

    // 2. Verify HTTP /snapshot matches all 6 courses, assessments, study sessions, and next actions
    const httpSnap = await httpGetJson(
      address.port,
      "/snapshot",
      bridge.getConsumerToken(),
    );
    expect(httpSnap.statusCode).toBe(200);
    const snapshot = VaultSnapshotSchema.parse(httpSnap.json);
    expect(snapshot.vault.obsidianVersion).toBe("1.15.1");
    expect(snapshot.courses).toHaveLength(6);
    expect(snapshot.assessments).toHaveLength(10);
    expect(snapshot.studySessions).toHaveLength(7);
    expect(snapshot.nextActions).toHaveLength(6);

    // 3. Burst of concurrent create/modify events -> serialized queue, strictly 1 message in flight
    const created1 = harness.putExternalFile(
      "gestão/trabalho complementar 20%.md",
      `---\ncadeira: gestão\ndata_avaliacao: 2027-01-20\npeso: 20%\nnota:\n---\n# Trabalho 1\n`,
    );
    const created2 = harness.putExternalFile(
      "gestão/mini teste 30%.md",
      `---\ncadeira: gestão\ndata_avaliacao: 2027-01-25\npeso: 30%\nnota:\n---\n# Mini Teste\n`,
    );
    const modified1 = harness.putExternalFile(
      "gestão/trabalho complementar 20%.md",
      `---\ncadeira: gestão\ndata_avaliacao: 2027-01-20\npeso: 20%\nnota: 17.5\n---\n# Trabalho 1 avaliado\n`,
    );

    const results = await Promise.all([
      controller.handleVaultFileCreateOrModify(created1.entry),
      // Duplicate identical modify+changed for created2 must deduplicate cleanly
      controller.handleMetadataChanged(created2.entry, undefined, created2.cache),
      controller.handleMetadataChanged(created2.entry, undefined, created2.cache),
      controller.handleMetadataChanged(modified1.entry, undefined, modified1.cache),
    ]);

    expect(results.every((r) => r === true)).toBe(true);
    const afterBurst = controller.getRuntimeStatus().bridgeMetrics;
    expect(afterBurst?.maxObservedInFlight).toBe(1);
    expect(afterBurst?.currentInFlight).toBe(0);
    expect(afterBurst?.queueLength).toBe(0);

    const snapAfterBurst = VaultSnapshotSchema.parse(
      (await httpGetJson(address.port, "/snapshot", bridge.getConsumerToken()))
        .json,
    );
    expect(snapAfterBurst.assessments).toHaveLength(12);
    const gradedWork = snapAfterBurst.assessments.find(
      (a) => a.notePath === "gestão/trabalho complementar 20%.md",
    );
    expect(gradedWork?.grade).toBe(17.5);

    // 4. Same-folder rename updates path cleanly
    const renamedSameFolder = harness.renameExternalFile(
      "gestão/mini teste 30%.md",
      "gestão/mini teste final 30%.md",
    );
    expect(
      await controller.handleVaultFileRenamed(
        renamedSameFolder,
        "gestão/mini teste 30%.md",
      ),
    ).toBe(true);

    const snapAfterRename = VaultSnapshotSchema.parse(
      (await httpGetJson(address.port, "/snapshot", bridge.getConsumerToken()))
        .json,
    );
    expect(
      snapAfterRename.assessments.some(
        (a) => a.notePath === "gestão/mini teste final 30%.md",
      ),
    ).toBe(true);

    // 5. Delete removes assessment cleanly
    harness.deleteExternalFile("gestão/mini teste final 30%.md");
    expect(
      await controller.handleVaultFileDeleted("gestão/mini teste final 30%.md"),
    ).toBe(true);
    const snapAfterDelete = VaultSnapshotSchema.parse(
      (await httpGetJson(address.port, "/snapshot", bridge.getConsumerToken()))
        .json,
    );
    expect(snapAfterDelete.assessments).toHaveLength(11);

    // 6. Cross-folder rename triggers automatic full snapshot reconciliation back to ready
    const movedToTemplates = harness.renameExternalFile(
      "gestão/trabalho complementar 20%.md",
      "Templates/trabalho complementar 20%.md",
    );
    expect(
      await controller.handleVaultFileRenamed(
        movedToTemplates,
        "gestão/trabalho complementar 20%.md",
      ),
    ).toBe(true);

    await waitForCondition(() => {
      const m = controller.getRuntimeStatus().bridgeMetrics;
      return (
        m !== null &&
        m.snapshotsConfirmedCount >= 2 &&
        m.lastBridgeState === "ready"
      );
    });

    const snapAfterCrossFolder = VaultSnapshotSchema.parse(
      (await httpGetJson(address.port, "/snapshot", bridge.getConsumerToken()))
        .json,
    );
    expect(snapAfterCrossFolder.assessments).toHaveLength(10);

    // 7. Clean plugin unload disconnects cleanly and never leaks tokens into logs
    await controller.stop();
    await waitForCondition(() => !bridge.getStatus().pluginConnected);
    expect(controller.getRuntimeStatus().bridgeMetrics?.state).toBe("stopped");
    expect(JSON.stringify(bridgeLogs)).not.toContain(bridge.getProducerToken());
    expect(JSON.stringify(controller.getLogger().getEntries())).not.toContain(
      bridge.getProducerToken(),
    );
  });

  it("executes full Phase 6 disconnect -> offline external Vault edits -> Bridge restart -> reconnect -> full snapshot reconciliation (Tests #10, #11)", async () => {
    const tempRoot = createTempDir("academic-os-e2e-reconcile-");
    const sessionFilePath = join(tempRoot, "session", "producer-session.json");
    const fakeVaultPath = join(tempRoot, "synthetic-reconcile-vault");

    // Step 1: Start Bridge #1
    const bridge1 = createLocalBridgeServer({
      port: 0,
      heartbeatIntervalMs: 0,
      referenceDate: "2026-12-09",
      producerSessionFilePath: sessionFilePath,
    });
    activeServers.push(bridge1);
    const addr1 = await bridge1.start();

    // Steps 2-4: Plugin connects, sends initial snapshot, Bridge #1 is ready
    const harness = new SyntheticObsidianVaultHarness(
      "academic-os-reconcile-vault",
      fakeVaultPath,
    );
    const controller = new AcademicOsSyncController({
      vaultPort: harness.toReadOnlyPort(),
      pluginVersion: "0.0.1",
      sessionFilePath,
      origin: "app://obsidian.md",
      referenceDate: "2026-12-09",
      metadataDebounceMs: 0,
      reconnectBaseDelayMs: 60,
      reconnectMaxDelayMs: 120,
    });
    activeControllers.push(controller);
    await controller.start();

    const status1 = BridgeStatusSchema.parse(
      (await httpGetJson(addr1.port, "/status", bridge1.getConsumerToken()))
        .json,
    );
    expect(status1.state).toBe("ready");
    expect(status1.pluginConnected).toBe(true);

    // Steps 5-6: External change while connected -> incremental event transmitted
    const onlineEdit = harness.putExternalFile(
      "gestão/avaliação online 25%.md",
      `---\ncadeira: gestão\ndata_avaliacao: 2027-01-18\npeso: 25%\nnota:\n---\n# Online\n`,
    );
    expect(
      await controller.handleMetadataChanged(
        onlineEdit.entry,
        undefined,
        onlineEdit.cache,
      ),
    ).toBe(true);
    expect(bridge1.getSnapshot()?.assessments).toHaveLength(11);

    // Step 7: Connection drops (Bridge #1 shuts down cleanly and removes its session file)
    await bridge1.stop();
    expect(existsSync(sessionFilePath)).toBe(false);
    await waitForCondition(
      () => controller.getRuntimeStatus().bridgeMetrics?.state === "reconnecting",
    );

    // Step 8: Additional external changes occur in the test Vault WHILE DISCONNECTED
    const offlineEdit = harness.putExternalFile(
      "gestão/avaliação offline 25%.md",
      `---\ncadeira: gestão\ndata_avaliacao: 2027-01-29\npeso: 25%\nnota: 18\n---\n# Offline\n`,
    );
    harness.deleteExternalFile("gestão/frequência exemplo 50%.md");

    // Plugin does NOT queue/replay incremental events while disconnected
    expect(
      await controller.handleMetadataChanged(
        offlineEdit.entry,
        undefined,
        offlineEdit.cache,
      ),
    ).toBe(false);
    expect(
      await controller.handleVaultFileDeleted(
        "gestão/frequência exemplo 50%.md",
      ),
    ).toBe(false);

    // Steps 9-12: Bridge #2 starts on a new port with a brand new producerToken ->
    // plugin automatically reconnects, reconciles via full snapshot, and Bridge #2 reaches exact state
    const bridge2 = createLocalBridgeServer({
      port: 0,
      heartbeatIntervalMs: 0,
      referenceDate: "2026-12-09",
      producerSessionFilePath: sessionFilePath,
    });
    activeServers.push(bridge2);
    const addr2 = await bridge2.start();
    expect(bridge2.getProducerToken()).not.toBe(bridge1.getProducerToken());

    await waitForCondition(() => {
      const m = controller.getRuntimeStatus().bridgeMetrics;
      return (
        m !== null &&
        m.state === "connected" &&
        m.snapshotConfirmed &&
        m.connectedPort === addr2.port &&
        m.snapshotsConfirmedCount >= 2
      );
    }, 5_000);

    const status2 = BridgeStatusSchema.parse(
      (await httpGetJson(addr2.port, "/status", bridge2.getConsumerToken()))
        .json,
    );
    expect(status2.state).toBe("ready");
    expect(status2.pluginConnected).toBe(true);
    expect(status2.lastSequence).toBe(1);

    const recoveredSnap = VaultSnapshotSchema.parse(
      (await httpGetJson(addr2.port, "/snapshot", bridge2.getConsumerToken()))
        .json,
    );
    // 10 initial + 1 online + 1 offline - 1 deleted offline = 11 assessments
    expect(recoveredSnap.assessments).toHaveLength(11);
    expect(
      recoveredSnap.assessments.some(
        (a) => a.notePath === "gestão/avaliação offline 25%.md" && a.grade === 18,
      ),
    ).toBe(true);
    expect(
      recoveredSnap.assessments.some(
        (a) => a.notePath === "gestão/frequência exemplo 50%.md",
      ),
    ).toBe(false);
    expect(
      controller.getRuntimeStatus().bridgeMetrics?.maxObservedInFlight,
    ).toBe(1);
  });
});
