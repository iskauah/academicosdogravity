import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  BridgeStatusSchema,
  VaultSnapshotSchema,
} from "@academic-os/contracts";
import {
  createLocalBridgeServer,
  resolveDefaultProducerSessionPath,
} from "@academic-os/local-bridge";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "../../..");
const FIXTURES_VAULT_DIR = resolve(REPO_ROOT, "fixtures/test-vault");
const PLUGIN_DIST_DIR = resolve(__dirname, "../dist");
const OBSIDIAN_EXE = resolve(
  process.env["LOCALAPPDATA"] ?? "",
  "Programs",
  "Obsidian",
  "Obsidian.exe",
);
const CDP_PORT = 9231;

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
        res.on("data", (chunk) => chunks.push(chunk));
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

async function waitFor(label, fn, timeoutMs = 25_000, intervalMs = 200) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) {
        return value;
      }
    } catch (err) {
      lastError = err;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(
    `Timed out waiting for "${label}" after ${timeoutMs}ms${lastError ? `: ${String(lastError)}` : ""}`,
  );
}

function hashDirectoryFiles(rootDir, currentDir = rootDir, acc = {}) {
  for (const item of readdirSync(currentDir, { withFileTypes: true }).sort(
    (a, b) => a.name.localeCompare(b.name),
  )) {
    if (item.name === ".obsidian") continue;
    const full = join(currentDir, item.name);
    if (item.isDirectory()) {
      hashDirectoryFiles(rootDir, full, acc);
    } else if (item.isFile()) {
      const rel = relative(rootDir, full).replaceAll("\\", "/");
      acc[rel] = createHash("sha256")
        .update(readFileSync(full))
        .digest("hex");
    }
  }
  return acc;
}

function killProcessTree(pid) {
  if (!pid) return;
  try {
    execFileSync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
  } catch {
    // Process may already have exited
  }
}

let cdpReqId = 1;
function cdpEval(ws, expression) {
  const id = cdpReqId++;
  return new Promise((resolvePromise, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`CDP eval timeout for id=${id}`)),
      10_000,
    );
    const onMsg = (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id === id) {
        clearTimeout(timer);
        ws.removeEventListener("message", onMsg);
        resolvePromise(msg?.result?.result?.value);
      }
    };
    ws.addEventListener("message", onMsg);
    ws.send(
      JSON.stringify({
        id,
        method: "Runtime.evaluate",
        params: { expression, awaitPromise: true, returnByValue: true },
      }),
    );
  });
}

if (!existsSync(OBSIDIAN_EXE)) {
  throw new Error(`Obsidian.exe not found at "${OBSIDIAN_EXE}"`);
}

const sessionFilePath = resolveDefaultProducerSessionPath();
const sessionDirPath = dirname(sessionFilePath);
if (existsSync(sessionFilePath)) {
  throw new Error(
    `Aborting: existing producer-session.json detected at "${sessionFilePath}"`,
  );
}

const tempRoot = mkdtempSync(join(tmpdir(), "academic-os-obsidian-1.15.1-"));
const isolatedVaultDir = join(tempRoot, "academic-os-test-vault");
const isolatedUserDataDir = join(tempRoot, "obsidian-userdata");
const bridgeLogs1 = [];
const bridgeLogs2 = [];

let obsidianChild;
let cdpWs;
let bridge1;
let bridge2;

try {
  // 1. Prepare isolated ephemeral test Vault copy from fixtures/test-vault
  cpSync(FIXTURES_VAULT_DIR, isolatedVaultDir, { recursive: true });
  const initialFileHashes = hashDirectoryFiles(isolatedVaultDir);

  // Install ONLY built plugin artifacts inside the isolated test Vault
  const pluginDir = join(
    isolatedVaultDir,
    ".obsidian",
    "plugins",
    "academic-os-bridge",
  );
  mkdirSync(pluginDir, { recursive: true });
  cpSync(join(PLUGIN_DIST_DIR, "main.js"), join(pluginDir, "main.js"));
  cpSync(
    join(PLUGIN_DIST_DIR, "manifest.json"),
    join(pluginDir, "manifest.json"),
  );
  writeFileSync(
    join(isolatedVaultDir, ".obsidian", "community-plugins.json"),
    JSON.stringify(["academic-os-bridge"], null, 2),
    "utf8",
  );

  // Isolated Electron user-data-dir pointing strictly ONLY to isolatedVaultDir
  mkdirSync(isolatedUserDataDir, { recursive: true });
  writeFileSync(
    join(isolatedUserDataDir, "obsidian.json"),
    JSON.stringify(
      {
        vaults: {
          academicostest006: {
            path: isolatedVaultDir,
            ts: Date.now(),
            open: true,
          },
        },
      },
      null,
      2,
    ),
    "utf8",
  );

  // 2. Start Local Bridge #1 using the REAL %LOCALAPPDATA%\academic-os\producer-session.json
  bridge1 = createLocalBridgeServer({
    port: 0,
    heartbeatIntervalMs: 15_000,
    referenceDate: "2026-12-09",
    producerSessionFilePath: sessionFilePath,
    logSink: { write: (entry) => bridgeLogs1.push(entry) },
  });
  const addr1 = await bridge1.start();

  // Capture live Windows icacls output on real %LOCALAPPDATA%\academic-os and producer-session.json
  const dirIcacls = execFileSync("icacls.exe", [sessionDirPath], {
    encoding: "utf8",
    windowsHide: true,
  }).trim();
  const fileIcacls = execFileSync("icacls.exe", [sessionFilePath], {
    encoding: "utf8",
    windowsHide: true,
  }).trim();

  console.log(
    JSON.stringify({
      step: "1.bridge1_started_and_acl_verified",
      port: addr1.port,
      sessionFilePath,
      dirIcacls,
      fileIcacls,
    }),
  );

  // 3. Launch real Obsidian Desktop 1.15.1 with isolated --user-data-dir
  obsidianChild = spawn(
    OBSIDIAN_EXE,
    [
      `--user-data-dir=${isolatedUserDataDir}`,
      `--remote-debugging-port=${CDP_PORT}`,
    ],
    {
      stdio: "ignore",
      windowsHide: false,
    },
  );

  // Connect to the isolated Obsidian test window to confirm first-open Vault trust (disable Restricted Mode)
  const pageTarget = await waitFor(
    "Obsidian 1.15.1 renderer window",
    async () => {
      const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json`);
      const list = await res.json();
      return (
        list.find(
          (t) =>
            t.type === "page" &&
            typeof t.url === "string" &&
            t.url.startsWith("app://obsidian.md"),
        ) ?? null
      );
    },
    20_000,
    300,
  );

  cdpWs = await new Promise((resolvePromise, reject) => {
    const sock = new WebSocket(pageTarget.webSocketDebuggerUrl);
    sock.addEventListener("open", () => resolvePromise(sock), { once: true });
    sock.addEventListener("error", reject, { once: true });
  });

  await waitFor(
    "Obsidian window.app initialized",
    () => cdpEval(cdpWs, "Boolean(window.app && window.app.plugins)"),
    15_000,
    200,
  );

  // Trust the newly created ephemeral test Vault (exits Restricted Mode on this isolated profile);
  // setEnable(true) automatically loads plugins listed in community-plugins.json (avoid double-enable).
  await cdpEval(
    cdpWs,
    `(async () => {
      if (!app.plugins.isEnabled()) {
        await app.plugins.setEnable(true);
      }
      return true;
    })()`,
  );

  // Wait for real Obsidian 1.15.1 plugin to connect, handshake, and submit initial snapshot
  const initialSnap = await waitFor(
    "Obsidian 1.15.1 initial snapshot",
    async () => {
      const res = await httpGetJson(
        addr1.port,
        "/snapshot",
        bridge1.getConsumerToken(),
      );
      return res.statusCode === 200 ? VaultSnapshotSchema.parse(res.json) : null;
    },
    25_000,
    250,
  );

  const pluginRuntimeInitial = await cdpEval(
    cdpWs,
    `(() => {
      const inst = app.plugins.plugins["academic-os-bridge"];
      return {
        windowOrigin: window.location.origin,
        pluginDataJsonExists: app.vault.adapter.exists(".obsidian/plugins/academic-os-bridge/data.json"),
        runtimeStatus: inst ? inst.getRuntimeStatus() : null,
      };
    })()`,
  );
  const pluginDataJsonExists = await cdpEval(
    cdpWs,
    `app.vault.adapter.exists(".obsidian/plugins/academic-os-bridge/data.json")`,
  );

  const handshakeLog1 = bridgeLogs1.find(
    (entry) => entry.event === "ws.handshake_accepted",
  );
  const status1 = BridgeStatusSchema.parse(
    (await httpGetJson(addr1.port, "/status", bridge1.getConsumerToken())).json,
  );
  const postInitialHashes = hashDirectoryFiles(isolatedVaultDir);
  const vaultReadOnlyIntact =
    JSON.stringify(initialFileHashes) === JSON.stringify(postInitialHashes);

  console.log(
    JSON.stringify({
      step: "2.obsidian_connected_and_initial_snapshot",
      windowOriginInObsidian: pluginRuntimeInitial?.windowOrigin ?? null,
      observedOriginOnBridge: handshakeLog1?.context?.origin ?? null,
      obsidianVersionReported: initialSnap.vault.obsidianVersion,
      pluginVersionReported: initialSnap.vault.pluginVersion,
      vaultName: initialSnap.vault.vaultName,
      authenticatedRole: handshakeLog1?.context?.authenticatedRole ?? null,
      clientKind: handshakeLog1?.context?.clientKind ?? null,
      bridgeState: status1.state,
      pluginConnected: status1.pluginConnected,
      courses: initialSnap.courses.length,
      assessments: initialSnap.assessments.length,
      studySessions: initialSnap.studySessions.length,
      nextActions: initialSnap.nextActions.length,
      metadataIndexingState:
        pluginRuntimeInitial?.runtimeStatus?.metadataIndexingState ?? null,
      lastSnapshotIndexingState:
        pluginRuntimeInitial?.runtimeStatus?.lastSnapshotIndexingState ?? null,
      snapshotFullyIndexed:
        pluginRuntimeInitial?.runtimeStatus?.snapshotFullyIndexed ?? null,
      metadataMetrics:
        pluginRuntimeInitial?.runtimeStatus?.lastSnapshotMetadataMetrics ??
        null,
      maxObservedInFlight:
        pluginRuntimeInitial?.runtimeStatus?.bridgeMetrics
          ?.maxObservedInFlight ?? null,
      pluginDataJsonExists,
      vaultReadOnlyIntact,
    }),
  );

  // 4. External OS create -> Obsidian detects & sends note.upserted
  const newNotePath = join(
    isolatedVaultDir,
    "gestão",
    "avaliação externa 25%.md",
  );
  writeFileSync(
    newNotePath,
    `---\ncadeira: gestão\ndata_avaliacao: 2027-01-22\npeso: 25%\nnota:\n---\n# Avaliação criada externamente\n`,
    "utf8",
  );

  const afterCreateSnap = await waitFor(
    "Obsidian note.upserted after external create",
    async () => {
      const res = await httpGetJson(
        addr1.port,
        "/snapshot",
        bridge1.getConsumerToken(),
      );
      if (res.statusCode !== 200) return null;
      const snap = VaultSnapshotSchema.parse(res.json);
      return snap.assessments.some(
        (a) => a.notePath === "gestão/avaliação externa 25%.md",
      )
        ? snap
        : null;
    },
    15_000,
    250,
  );

  // 5. External OS modify -> Obsidian metadataCache detects grade update -> note.upserted
  writeFileSync(
    newNotePath,
    `---\ncadeira: gestão\ndata_avaliacao: 2027-01-22\npeso: 25%\nnota: 16.5\n---\n# Avaliação atualizada externamente\n`,
    "utf8",
  );

  const afterModifySnap = await waitFor(
    "Obsidian note.upserted after external modify",
    async () => {
      const res = await httpGetJson(
        addr1.port,
        "/snapshot",
        bridge1.getConsumerToken(),
      );
      if (res.statusCode !== 200) return null;
      const snap = VaultSnapshotSchema.parse(res.json);
      return snap.assessments.some(
        (a) =>
          a.notePath === "gestão/avaliação externa 25%.md" && a.grade === 16.5,
      )
        ? snap
        : null;
    },
    15_000,
    250,
  );

  // 6. External OS rename (same folder) -> Obsidian sends note.renamed
  const renamedNotePath = join(
    isolatedVaultDir,
    "gestão",
    "avaliação renomeada 25%.md",
  );
  renameSync(newNotePath, renamedNotePath);

  const afterRenameSnap = await waitFor(
    "Obsidian note.renamed after external rename",
    async () => {
      const res = await httpGetJson(
        addr1.port,
        "/snapshot",
        bridge1.getConsumerToken(),
      );
      if (res.statusCode !== 200) return null;
      const snap = VaultSnapshotSchema.parse(res.json);
      return snap.assessments.some(
        (a) => a.notePath === "gestão/avaliação renomeada 25%.md",
      )
        ? snap
        : null;
    },
    15_000,
    250,
  );

  // 7. External OS delete -> Obsidian sends note.deleted
  unlinkSync(renamedNotePath);

  const afterDeleteSnap = await waitFor(
    "Obsidian note.deleted after external delete",
    async () => {
      const res = await httpGetJson(
        addr1.port,
        "/snapshot",
        bridge1.getConsumerToken(),
      );
      if (res.statusCode !== 200) return null;
      const snap = VaultSnapshotSchema.parse(res.json);
      return snap.assessments.length === 10 ? snap : null;
    },
    15_000,
    250,
  );

  console.log(
    JSON.stringify({
      step: "3.obsidian_incremental_events_verified",
      afterCreateAssessments: afterCreateSnap.assessments.length,
      afterModifyGrade:
        afterModifySnap.assessments.find(
          (a) => a.notePath === "gestão/avaliação externa 25%.md",
        )?.grade ?? null,
      afterRenamePresent: afterRenameSnap.assessments.some(
        (a) => a.notePath === "gestão/avaliação renomeada 25%.md",
      ),
      afterDeleteAssessments: afterDeleteSnap.assessments.length,
      lastSequenceBridge1: afterDeleteSnap.sequence,
    }),
  );

  // 8. Disconnect (stop Bridge #1) -> external offline edits -> restart Bridge #2 -> automatic reconnect & full reconciliation
  await bridge1.stop();
  const cleanedAfterBridge1Stop = !existsSync(sessionFilePath);

  // Wait briefly for Obsidian to observe disconnect, then mutate test Vault externally while disconnected
  await new Promise((r) => setTimeout(r, 800));
  const offlineNotePath = join(
    isolatedVaultDir,
    "gestão",
    "avaliação offline 50%.md",
  );
  writeFileSync(
    offlineNotePath,
    `---\ncadeira: gestão\ndata_avaliacao: 2027-01-30\npeso: 50%\nnota: 19\n---\n# Criada durante desconexão\n`,
    "utf8",
  );
  await new Promise((r) => setTimeout(r, 1_000));

  // Start Bridge #2 on new ephemeral port with fresh producerToken
  bridge2 = createLocalBridgeServer({
    port: 0,
    heartbeatIntervalMs: 15_000,
    referenceDate: "2026-12-09",
    producerSessionFilePath: sessionFilePath,
    logSink: { write: (entry) => bridgeLogs2.push(entry) },
  });
  const addr2 = await bridge2.start();

  const reconciledSnap = await waitFor(
    "Obsidian reconnect and full snapshot reconciliation on Bridge #2",
    async () => {
      const res = await httpGetJson(
        addr2.port,
        "/snapshot",
        bridge2.getConsumerToken(),
      );
      if (res.statusCode !== 200) return null;
      const snap = VaultSnapshotSchema.parse(res.json);
      return snap.assessments.some(
        (a) =>
          a.notePath === "gestão/avaliação offline 50%.md" && a.grade === 19,
      )
        ? snap
        : null;
    },
    30_000,
    250,
  );

  const handshakeLog2 = bridgeLogs2.find(
    (entry) => entry.event === "ws.handshake_accepted",
  );
  const status2 = BridgeStatusSchema.parse(
    (await httpGetJson(addr2.port, "/status", bridge2.getConsumerToken())).json,
  );
  const pluginMetricsAfterReconnect = await cdpEval(
    cdpWs,
    `app.plugins.plugins["academic-os-bridge"]?.getRuntimeStatus()?.bridgeMetrics ?? null`,
  );

  // 9. Clean plugin unload inside Obsidian 1.15.1 (disablePlugin -> onunload())
  await cdpEval(cdpWs, `app.plugins.disablePlugin("academic-os-bridge")`);
  const disconnectedCleanly = await waitFor(
    "Bridge #2 observes clean plugin unload",
    async () => {
      const st = BridgeStatusSchema.parse(
        (await httpGetJson(addr2.port, "/status", bridge2.getConsumerToken()))
          .json,
      );
      return st.pluginConnected === false ? st : null;
    },
    10_000,
    150,
  );

  const pluginDataJsonStillAbsent = !(await cdpEval(
    cdpWs,
    `app.vault.adapter.exists(".obsidian/plugins/academic-os-bridge/data.json")`,
  ));

  console.log(
    JSON.stringify({
      step: "4.obsidian_reconnect_reconciliation_and_clean_unload_verified",
      cleanedAfterBridge1Stop,
      bridge1Port: addr1.port,
      bridge2Port: addr2.port,
      distinctProducerTokens:
        bridge1.getProducerToken() !== bridge2.getProducerToken(),
      observedOriginOnReconnect: handshakeLog2?.context?.origin ?? null,
      reconciledBridgeState: status2.state,
      reconciledPluginConnected: status2.pluginConnected,
      reconciledSequence: reconciledSnap.sequence,
      reconciledAssessments: reconciledSnap.assessments.length,
      offlineNoteRecovered: reconciledSnap.assessments.some(
        (a) =>
          a.notePath === "gestão/avaliação offline 50%.md" && a.grade === 19,
      ),
      maxObservedInFlight:
        pluginMetricsAfterReconnect?.maxObservedInFlight ?? null,
      cleanUnloadPluginConnected: disconnectedCleanly.pluginConnected,
      cleanUnloadBridgeState: disconnectedCleanly.state,
      pluginDataJsonStillAbsent,
      tokensNeverInLogs:
        !JSON.stringify(bridgeLogs1).includes(bridge1.getProducerToken()) &&
        !JSON.stringify(bridgeLogs2).includes(bridge2.getProducerToken()),
    }),
  );
} finally {
  if (cdpWs !== undefined) {
    try {
      cdpWs.close();
    } catch {
      // ignore
    }
  }
  killProcessTree(obsidianChild?.pid);
  await new Promise((r) => setTimeout(r, 800));
  if (bridge1 !== undefined) {
    await bridge1.stop();
  }
  if (bridge2 !== undefined) {
    await bridge2.stop();
  }
  const sessionCleanedFinal = !existsSync(sessionFilePath);
  try {
    rmSync(tempRoot, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup after Windows file handle release
  }
  console.log(
    JSON.stringify({
      step: "5.clean_shutdown",
      sessionCleanedFinal,
      tempDirRemoved: !existsSync(tempRoot),
    }),
  );
}
