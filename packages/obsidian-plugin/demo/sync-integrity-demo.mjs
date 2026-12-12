import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { VaultSnapshotSchema } from "@academic-os/contracts";
import { parseMarkdownFrontmatter } from "@academic-os/domain";
import { createLocalBridgeServer } from "@academic-os/local-bridge";
import esbuild from "esbuild";

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = resolve(__dirname, "../../../fixtures/test-vault");
const PLUGIN_SRC_INDEX = resolve(__dirname, "../src/index.ts");

function httpGetJson(port, path, token) {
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
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () =>
          resolvePromise({
            statusCode: res.statusCode ?? 0,
            json: JSON.parse(Buffer.concat(chunks).toString("utf8")),
          }),
        );
      },
    );
    req.on("error", reject);
    req.end();
  });
}

async function waitFor(predicate, timeoutMs = 5_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("Timeout waiting for demo condition");
}

function loadSyntheticFixtures() {
  const map = new Map();
  function walk(rootDir, curDir = rootDir) {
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
        map.set(relPath, {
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
  walk(FIXTURES_DIR);
  return map;
}

const tempRoot = mkdtempSync(join(tmpdir(), "academic-os-006-1-demo-"));
const pluginApiOut = join(tempRoot, "plugin-api.cjs");
await esbuild.build({
  entryPoints: [PLUGIN_SRC_INDEX],
  outfile: pluginApiOut,
  bundle: true,
  format: "cjs",
  platform: "node",
  target: "es2022",
  conditions: ["@academic-os/source"],
  external: ["obsidian", "electron", "bufferutil", "utf-8-validate"],
});
const requireFromPlugin = createRequire(pathToFileURL(PLUGIN_SRC_INDEX).href);
const { AcademicOsSyncController } = requireFromPlugin(pluginApiOut);

try {
  // =========================================================================
  // DEMO 1 (F-01): Sincronização inicial com alterações concorrentes
  // =========================================================================
  const session1 = join(tempRoot, "demo1", "producer-session.json");
  const bridge1 = createLocalBridgeServer({
    port: 0,
    heartbeatIntervalMs: 0,
    referenceDate: "2026-12-09",
    producerSessionFilePath: session1,
  });
  const addr1 = await bridge1.start();
  const files1 = loadSyntheticFixtures();

  let injected = false;
  let eventsBeforeSnapshot = -1;
  const bufferedPromises = [];

  const ctrl1 = new AcademicOsSyncController({
    vaultPort: {
      getVaultName: () => "demo-f01-vault",
      getVaultBasePath: () => join(tempRoot, "demo1-vault"),
      getMarkdownFiles: () => [...files1.values()].map((f) => f.entry),
      cachedRead: async (file) => {
        if (
          !injected &&
          file.path === "microeconomia/trabalho de grupo exemplo 40%.md"
        ) {
          injected = true;
          eventsBeforeSnapshot = bridge1.getDiagnostics().counters.eventsAccepted;

          // 1. Criação + 2 edições consecutivas no mesmo ficheiro durante a leitura inicial
          const newPath = "gestão/nota-concorrente 20%.md";
          const entry = {
            path: newPath,
            basename: "nota-concorrente 20%",
            extension: "md",
            mtimeMs: 1765320001000,
          };
          files1.set(newPath, {
            entry,
            content: `---\ncadeira: gestão\ndata_avaliacao: 2027-01-20\npeso: 20%\nnota:\n---\n`,
            cache: {
              frontmatter: {
                cadeira: "gestão",
                data_avaliacao: "2027-01-20",
                peso: "20%",
                nota: null,
              },
            },
          });
          bufferedPromises.push(ctrl1.handleVaultFileCreateOrModify(entry));

          const finalCache = {
            frontmatter: {
              cadeira: "gestão",
              data_avaliacao: "2027-01-20",
              peso: "20%",
              nota: 18,
            },
          };
          files1.set(newPath, {
            entry,
            content: `---\ncadeira: gestão\ndata_avaliacao: 2027-01-20\npeso: 20%\nnota: 18\n---\n`,
            cache: finalCache,
          });
          bufferedPromises.push(
            ctrl1.handleMetadataChanged(entry, undefined, finalCache),
          );

          // 2. Eliminação de nota já lida antes da confirmação do snapshot
          files1.delete("gestão/frequência exemplo 50%.md");
          bufferedPromises.push(
            ctrl1.handleVaultFileDeleted("gestão/frequência exemplo 50%.md"),
          );
        }
        return files1.get(file.path)?.content ?? "";
      },
      getFileCache: (file) => files1.get(file.path)?.cache ?? null,
      getObsidianVersion: () => "1.15.1",
    },
    pluginVersion: "0.0.1",
    sessionFilePath: session1,
    origin: "app://obsidian.md",
    referenceDate: "2026-12-09",
  });

  ctrl1.prepare();
  await ctrl1.start();
  await Promise.all(bufferedPromises);
  await waitFor(
    () =>
      ctrl1.getRuntimeStatus().pendingBufferLength === 0 &&
      ctrl1.getRuntimeStatus().bridgeMetrics?.currentInFlight === 0,
  );

  const snap1 = VaultSnapshotSchema.parse(
    (await httpGetJson(addr1.port, "/snapshot", bridge1.getConsumerToken()))
      .json,
  );
  const st1 = ctrl1.getRuntimeStatus();

  console.log(
    JSON.stringify({
      demo: "1.f01_concurrent_initial_sync",
      eventsSentBeforeSnapshotConfirmed: eventsBeforeSnapshot,
      bufferedEventsCaptured: st1.totalBufferedEventsCaptured,
      coalescedEventsTransmitted: st1.bridgeMetrics?.eventsConfirmedCount,
      maxObservedInFlight: st1.bridgeMetrics?.maxObservedInFlight,
      finalAssessmentsCount: snap1.assessments.length,
      concurrentNoteGrade:
        snap1.assessments.find(
          (a) => a.notePath === "gestão/nota-concorrente 20%.md",
        )?.grade ?? null,
      deletedNoteRemoved: !snap1.assessments.some(
        (a) => a.notePath === "gestão/frequência exemplo 50%.md",
      ),
      metadataMetrics: st1.lastSnapshotMetadataMetrics,
    }),
  );

  await ctrl1.stop();
  await bridge1.stop();

  // =========================================================================
  // DEMO 2 (F-02): Indexação parcial (timeout) seguida de resolução e reconciliação
  // =========================================================================
  const session2 = join(tempRoot, "demo2", "producer-session.json");
  const bridge2 = createLocalBridgeServer({
    port: 0,
    heartbeatIntervalMs: 0,
    referenceDate: "2026-12-09",
    producerSessionFilePath: session2,
  });
  const addr2 = await bridge2.start();
  const files2 = loadSyntheticFixtures();
  const latePath = "gestão/avaliação-indexada-tarde 50%.md";
  files2.set(latePath, {
    entry: {
      path: latePath,
      basename: "avaliação-indexada-tarde 50%",
      extension: "md",
      mtimeMs: 1765320000000,
    },
    content: `---\ncadeira: gestão\ndata_avaliacao: 2027-01-29\npeso: 50%\nnota: 17.5\ntags:\n- exame\n---\n`,
    cache: {
      frontmatter: {
        cadeira: "gestão",
        data_avaliacao: "2027-01-29",
        peso: "50%",
        nota: 17.5,
        tags: ["exame"],
      },
    },
  });

  let cacheReady = false;
  let fireResolved;

  const ctrl2 = new AcademicOsSyncController({
    vaultPort: {
      getVaultName: () => "demo-f02-vault",
      getVaultBasePath: () => join(tempRoot, "demo2-vault"),
      getMarkdownFiles: () => [...files2.values()].map((f) => f.entry),
      cachedRead: async (file) => files2.get(file.path)?.content ?? "",
      getFileCache: (file) => {
        if (!cacheReady && file.path === latePath) return null;
        return files2.get(file.path)?.cache ?? null;
      },
      getObsidianVersion: () => "1.15.1",
    },
    metadataReadinessPort: {
      getIndexingProgress: () => ({
        totalMarkdownFiles: files2.size,
        indexedFiles: cacheReady ? files2.size : files2.size - 1,
      }),
      subscribeResolved: (cb) => {
        fireResolved = cb;
        return () => {
          fireResolved = undefined;
        };
      },
    },
    metadataIndexingTimeoutMs: 60,
    pluginVersion: "0.0.1",
    sessionFilePath: session2,
    origin: "app://obsidian.md",
    referenceDate: "2026-12-09",
  });

  ctrl2.prepare();
  await ctrl2.start();

  const partialSt = ctrl2.getRuntimeStatus();
  const partialSnap = VaultSnapshotSchema.parse(
    (await httpGetJson(addr2.port, "/snapshot", bridge2.getConsumerToken()))
      .json,
  );

  // Trigger late MetadataCache `resolved` event -> automatic full reconciliation
  cacheReady = true;
  fireResolved?.();

  await waitFor(
    () =>
      ctrl2.getRuntimeStatus().snapshotFullyIndexed === true &&
      (ctrl2.getRuntimeStatus().bridgeMetrics?.snapshotsConfirmedCount ?? 0) >= 2,
  );

  const completeSt = ctrl2.getRuntimeStatus();
  const completeSnap = VaultSnapshotSchema.parse(
    (await httpGetJson(addr2.port, "/snapshot", bridge2.getConsumerToken()))
      .json,
  );

  console.log(
    JSON.stringify({
      demo: "2.f02_partial_indexing_then_reconciliation",
      afterTimeout: {
        metadataIndexingState: partialSt.metadataIndexingState,
        lastSnapshotIndexingState: partialSt.lastSnapshotIndexingState,
        snapshotFullyIndexed: partialSt.snapshotFullyIndexed,
        assessments: partialSnap.assessments.length,
        metadataMetrics: partialSt.lastSnapshotMetadataMetrics,
      },
      afterLateResolved: {
        metadataIndexingState: completeSt.metadataIndexingState,
        lastSnapshotIndexingState: completeSt.lastSnapshotIndexingState,
        snapshotFullyIndexed: completeSt.snapshotFullyIndexed,
        snapshotsConfirmedCount: completeSt.bridgeMetrics?.snapshotsConfirmedCount,
        assessments: completeSnap.assessments.length,
        lateNoteRecoveredGrade:
          completeSnap.assessments.find((a) => a.notePath === latePath)?.grade ??
          null,
        metadataMetrics: completeSt.lastSnapshotMetadataMetrics,
      },
    }),
  );

  await ctrl2.stop();
  await bridge2.stop();
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}
