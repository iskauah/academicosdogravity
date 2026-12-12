import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PROTOCOL_VERSION } from "@academic-os/contracts";
import { buildVaultSnapshot } from "@academic-os/domain";
import { WebSocket } from "ws";
import { createLocalBridgeServer } from "../dist/index.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const SYNTHETIC_VAULT_DIR = resolve(__dirname, "../../../fixtures/test-vault");

function loadSyntheticVaultFiles(baseDir, currentDir = baseDir, acc = []) {
  const entries = readdirSync(currentDir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    const fullPath = resolve(currentDir, entry.name);
    if (entry.isDirectory()) {
      loadSyntheticVaultFiles(baseDir, fullPath, acc);
    } else if (entry.isFile()) {
      acc.push({
        path: relative(baseDir, fullPath).replaceAll("\\", "/"),
        rawContent: readFileSync(fullPath, "utf8"),
      });
    }
  }
  return acc;
}

function httpGet(port, path, headers = {}) {
  return new Promise((resolvePromise, reject) => {
    const req = httpRequest(
      { host: "127.0.0.1", port, path, method: "GET", headers },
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

function nextWsJson(ws) {
  return new Promise((resolvePromise, reject) => {
    const timer = setTimeout(
      () => reject(new Error("WebSocket response timeout")),
      3000,
    );
    ws.once("message", (raw) => {
      clearTimeout(timer);
      resolvePromise(JSON.parse(raw.toString("utf8")));
    });
  });
}

async function openPluginClient(wsUrl, token) {
  const ws = await new Promise((resolvePromise, reject) => {
    const socket = new WebSocket(wsUrl, {
      headers: {
        Authorization: `Bearer ${token}`,
        Origin: "app://obsidian.md",
      },
    });
    socket.once("open", () => resolvePromise(socket));
    socket.once("error", reject);
  });

  const handshakeReplyPromise = nextWsJson(ws);
  ws.send(
    JSON.stringify({
      type: "handshake.request",
      protocolVersion: PROTOCOL_VERSION,
      messageId: randomUUID(),
      timestamp: new Date().toISOString(),
      clientKind: "obsidian-plugin",
      clientVersion: "0.0.1",
      capabilities: [
        "vault.snapshot.read",
        "vault.events.stream",
        "bridge.status.read",
      ],
    }),
  );
  const handshakeReply = await handshakeReplyPromise;
  return { ws, handshakeReply };
}

function makeSyntheticSnapshot(files, sequence) {
  return buildVaultSnapshot(files, {
    vault: {
      vaultId: "synthetic-demo-vault",
      vaultName: "test-vault",
      obsidianVersion: "1.15.1",
      pluginVersion: "0.0.1",
    },
    messageId: randomUUID(),
    snapshotId: randomUUID(),
    timestamp: new Date().toISOString(),
    sequence,
    referenceDate: "2026-12-09",
  }).snapshot;
}

const logs = [];
const demoSessionDir = mkdtempSync(join(tmpdir(), "academic-os-demo-session-"));
const demoSessionFile = join(demoSessionDir, "producer-session.json");
const bridge = createLocalBridgeServer({
  port: 0,
  heartbeatIntervalMs: 0,
  referenceDate: "2026-12-09",
  producerSessionFilePath: demoSessionFile,
  logSink: { write: (entry) => logs.push(entry) },
});

try {
  // 1. Arranque da Bridge com dois tokens independentes (producerToken vs consumerToken)
  const address = await bridge.start();
  const producerToken = bridge.getProducerToken();
  const consumerToken = bridge.getConsumerToken();
  const consumerAuthHeaders = { Authorization: `Bearer ${consumerToken}` };

  console.log(
    JSON.stringify({
      step: "1.bridge_started",
      host: address.host,
      port: address.port,
      producerTokenEntropyChars: producerToken.length,
      consumerTokenEntropyChars: consumerToken.length,
      tokensAreDistinct: producerToken !== consumerToken,
      tokensRedactedInLogs:
        !JSON.stringify(logs).includes(producerToken) &&
        !JSON.stringify(logs).includes(consumerToken),
    }),
  );

  // 2. Autenticação (rejeição sem token vs. sucesso com consumerToken em HTTP read-only)
  const unauthRes = await httpGet(address.port, "/health");
  console.log(
    JSON.stringify({
      step: "2.auth_verification",
      unauthenticatedStatus: unauthRes.statusCode,
      unauthenticatedCode: unauthRes.json.code,
    }),
  );

  // 3. Consulta de health e status (via consumerToken)
  const healthRes = await httpGet(address.port, "/health", consumerAuthHeaders);
  const statusRes = await httpGet(address.port, "/status", consumerAuthHeaders);
  console.log(
    JSON.stringify({
      step: "3.health_and_status",
      health: healthRes.json,
      statusState: statusRes.json.state,
      pluginConnected: statusRes.json.pluginConnected,
    }),
  );

  // 4. Envio de snapshot sintético via WebSocket autenticado com producerToken
  const syntheticFiles = loadSyntheticVaultFiles(SYNTHETIC_VAULT_DIR);
  const { ws: plugin1, handshakeReply } = await openPluginClient(
    address.wsUrl,
    producerToken,
  );
  const snap1 = makeSyntheticSnapshot(syntheticFiles, 1);
  const snap1AckPromise = nextWsJson(plugin1);
  plugin1.send(JSON.stringify(snap1));
  const snap1Ack = await snap1AckPromise;

  console.log(
    JSON.stringify({
      step: "4.snapshot_sent",
      handshakeStatus: handshakeReply.status,
      snapshotId: snap1.snapshotId,
      ackState: snap1Ack.state,
      ackSequence: snap1Ack.lastSequence,
    }),
  );

  // 5. Consulta do snapshot através de HTTP (via consumerToken)
  const httpSnapRes = await httpGet(
    address.port,
    "/snapshot",
    consumerAuthHeaders,
  );
  console.log(
    JSON.stringify({
      step: "5.snapshot_http_read",
      statusCode: httpSnapRes.statusCode,
      courses: httpSnapRes.json.courses.length,
      assessments: httpSnapRes.json.assessments.length,
      studySessions: httpSnapRes.json.studySessions.length,
      nextActions: httpSnapRes.json.nextActions.length,
    }),
  );

  // 6. Comunicação WebSocket — evento incremental válido (NoteUpserted)
  const upsertEvent = {
    type: "note.upserted",
    protocolVersion: PROTOCOL_VERSION,
    messageId: randomUUID(),
    timestamp: new Date().toISOString(),
    vaultId: "synthetic-demo-vault",
    sequence: 2,
    notePath: "gestão/trabalho complementar 50%.md",
    title: "trabalho complementar 50%",
    courseId: "gestão",
    contentHash: "d".repeat(64),
    modifiedAt: new Date().toISOString(),
    frontmatter: {
      cadeira: "gestão",
      data_avaliacao: "2027-01-25",
      peso: "50%",
      nota: null,
    },
    tags: [],
  };
  const upsertAckPromise = nextWsJson(plugin1);
  plugin1.send(JSON.stringify(upsertEvent));
  const upsertAck = await upsertAckPromise;
  const afterEventSnap = await httpGet(
    address.port,
    "/snapshot",
    consumerAuthHeaders,
  );

  console.log(
    JSON.stringify({
      step: "6.ws_incremental_event",
      ackSequence: upsertAck.lastSequence,
      assessmentsAfterUpsert: afterEventSnap.json.assessments.length,
    }),
  );

  // 7. Rejeição de mensagem inválida via WebSocket (sem corromper o estado)
  const invalidReplyPromise = nextWsJson(plugin1);
  plugin1.send(JSON.stringify({ type: "vault.snapshot", malformed: true }));
  const invalidReply = await invalidReplyPromise;
  const afterInvalidSnap = await httpGet(
    address.port,
    "/snapshot",
    consumerAuthHeaders,
  );

  console.log(
    JSON.stringify({
      step: "7.invalid_message_rejected",
      errorCode: invalidReply.code,
      statePreservedSequence: afterInvalidSnap.json.sequence,
      statePreservedAssessments: afterInvalidSnap.json.assessments.length,
    }),
  );

  // 8. Desconexão do plugin
  await new Promise((resolvePromise) => {
    plugin1.once("close", resolvePromise);
    plugin1.close();
  });
  await new Promise((r) => setTimeout(r, 30));

  const statusAfterDrop = await httpGet(
    address.port,
    "/status",
    consumerAuthHeaders,
  );
  const diagAfterDrop = await httpGet(
    address.port,
    "/diagnostics",
    consumerAuthHeaders,
  );
  console.log(
    JSON.stringify({
      step: "8.plugin_disconnected",
      state: statusAfterDrop.json.state,
      pluginConnected: statusAfterDrop.json.pluginConnected,
      reconciliationRequired: diagAfterDrop.json.reconciliationRequired,
    }),
  );

  // 9. Reconexão com producerToken e recuperação do snapshot
  const { ws: plugin2, handshakeReply: reconnectHandshake } =
    await openPluginClient(address.wsUrl, producerToken);
  const snap2 = makeSyntheticSnapshot(syntheticFiles, 1);
  const snap2AckPromise = nextWsJson(plugin2);
  plugin2.send(JSON.stringify(snap2));
  const snap2Ack = await snap2AckPromise;
  const recoveredSnap = await httpGet(
    address.port,
    "/snapshot",
    consumerAuthHeaders,
  );

  console.log(
    JSON.stringify({
      step: "9.reconnected_and_recovered",
      handshakeStatus: reconnectHandshake.status,
      recoveredSnapshotId: recoveredSnap.json.snapshotId,
      state: snap2Ack.state,
      pluginConnected: snap2Ack.pluginConnected,
      assessmentsRecovered: recoveredSnap.json.assessments.length,
      tokensNeverLogged:
        !JSON.stringify(logs).includes(producerToken) &&
        !JSON.stringify(logs).includes(consumerToken),
    }),
  );

  await new Promise((resolvePromise) => {
    plugin2.once("close", resolvePromise);
    plugin2.close();
  });
} finally {
  await bridge.stop();
  const sessionCleanedUp = !existsSync(demoSessionFile);
  rmSync(demoSessionDir, { recursive: true, force: true });
  if (!sessionCleanedUp) {
    throw new Error("Expected producer-session.json to be deleted cleanly on bridge.stop()");
  }
}
