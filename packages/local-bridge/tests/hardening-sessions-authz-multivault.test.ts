import { randomUUID } from "node:crypto";
import {
  BridgeStatusSchema,
  PROTOCOL_VERSION,
  ProtocolErrorSchema,
  type NoteDeleted,
  type NoteUpserted,
} from "@academic-os/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import {
  BridgeLogger,
  LocalBridgeServer,
  createLocalBridgeServer,
} from "../src/index.js";
import {
  MemoryLogSink,
  closeWsCleanly,
  connectAndHandshake,
  createSyntheticSnapshot,
  nextWsJsonMessage,
  sendRawHttpRequest,
} from "./test-helpers.js";

const VALID_HASH = "e".repeat(64);
const activeServers: LocalBridgeServer[] = [];
const activeSockets: WebSocket[] = [];

async function startTrackedBridge(
  options?: ConstructorParameters<typeof LocalBridgeServer>[0],
) {
  const server = createLocalBridgeServer({
    port: 0,
    heartbeatIntervalMs: 0,
    referenceDate: "2026-12-09",
    producerSessionFilePath: false,
    ...options,
  });
  activeServers.push(server);
  const address = await server.start();
  return { server, address };
}

function createSampleUpsert(vaultId: string, sequence: number): NoteUpserted {
  return {
    type: "note.upserted",
    protocolVersion: PROTOCOL_VERSION,
    messageId: randomUUID(),
    timestamp: "2026-12-09T23:20:00.000Z",
    vaultId,
    sequence,
    notePath: "gestão/avaliação extra 50%.md",
    title: "avaliação extra 50%",
    courseId: "gestão",
    contentHash: VALID_HASH,
    modifiedAt: "2026-12-09T23:20:00.000Z",
    frontmatter: {
      cadeira: "gestão",
      data_avaliacao: "2027-01-25",
      peso: "50%",
      nota: null,
    },
    tags: [],
  };
}

function createSampleDelete(vaultId: string, sequence: number): NoteDeleted {
  return {
    type: "note.deleted",
    protocolVersion: PROTOCOL_VERSION,
    messageId: randomUUID(),
    timestamp: "2026-12-09T23:21:00.000Z",
    vaultId,
    sequence,
    notePath: "gestão/frequência exemplo 50%.md",
  };
}

afterEach(async () => {
  while (activeSockets.length > 0) {
    const ws = activeSockets.pop();
    if (ws !== undefined) {
      await closeWsCleanly(ws);
    }
  }
  while (activeServers.length > 0) {
    const server = activeServers.pop();
    if (server !== undefined) {
      await server.stop();
    }
  }
});

describe("Mission 005.1 Hardening — Single Producer & Zombie Session Protection", () => {
  it("revokes previous plugin session upon takeover and blocks both incremental events and snapshots from the revoked zombie session", async () => {
    const logSink = new MemoryLogSink();
    const { server, address } = await startTrackedBridge({ logSink });
    const producerToken = server.getProducerToken();
    const consumerToken = server.getConsumerToken();

    // Two obsidian-plugin sessions connected simultaneously to the same vault
    const plugin1 = await connectAndHandshake(
      address.wsUrl,
      producerToken,
      "obsidian-plugin",
    );
    const plugin2 = await connectAndHandshake(
      address.wsUrl,
      producerToken,
      "obsidian-plugin",
    );
    activeSockets.push(plugin1.ws, plugin2.ws);

    // 1. plugin1 establishes initial snapshot on vault-main
    const snap1 = createSyntheticSnapshot({
      vaultId: "vault-main",
      sequence: 1,
    });
    const ack1 = nextWsJsonMessage(plugin1.ws);
    const plugin2Broadcast1 = nextWsJsonMessage(plugin2.ws);
    plugin1.ws.send(JSON.stringify(snap1));
    await ack1;
    await plugin2Broadcast1;

    // 2. plugin2 sends an incremental event BEFORE taking ownership => rejected, plugin1 remains owner
    const nonOwnerErrPromise = nextWsJsonMessage(plugin2.ws);
    plugin2.ws.send(JSON.stringify(createSampleUpsert("vault-main", 2)));
    const nonOwnerErr = ProtocolErrorSchema.parse(await nonOwnerErrPromise);
    expect(nonOwnerErr.code).toBe("UNAUTHORIZED");
    expect(server.getSnapshot("vault-main")?.assessments).toHaveLength(10);

    // 3. plugin2 takes over vault-main with a fresh snapshot => plugin1 is permanently revoked
    const snap2 = createSyntheticSnapshot({
      vaultId: "vault-main",
      sequence: 1,
    });
    const ack2 = nextWsJsonMessage(plugin2.ws);
    const plugin1Broadcast2 = nextWsJsonMessage(plugin1.ws);
    plugin2.ws.send(JSON.stringify(snap2));
    const status2 = BridgeStatusSchema.parse(await ack2);
    await plugin1Broadcast2;

    expect(status2.activeVaultId).toBe("vault-main");
    expect(status2.lastSnapshotId).toBe(snap2.snapshotId);
    expect(status2.state).toBe("ready");

    // 4. Revoked plugin1 attempts to send an incremental event => REJECTED, projection untouched
    const zombieEventErrPromise = nextWsJsonMessage(plugin1.ws);
    plugin1.ws.send(JSON.stringify(createSampleDelete("vault-main", 2)));
    const zombieEventErr = ProtocolErrorSchema.parse(
      await zombieEventErrPromise,
    );
    expect(zombieEventErr.code).toBe("UNAUTHORIZED");
    expect(server.getSnapshot("vault-main")?.snapshotId).toBe(snap2.snapshotId);
    expect(server.getSnapshot("vault-main")?.assessments).toHaveLength(10);

    // 5. Revoked plugin1 attempts to reclaim vault-main with a brand new snapshot => REJECTED, projection untouched
    const zombieSnap = createSyntheticSnapshot({
      vaultId: "vault-main",
      sequence: 99,
    });
    const zombieSnapErrPromise = nextWsJsonMessage(plugin1.ws);
    plugin1.ws.send(JSON.stringify(zombieSnap));
    const zombieSnapErr = ProtocolErrorSchema.parse(await zombieSnapErrPromise);
    expect(zombieSnapErr.code).toBe("UNAUTHORIZED");
    expect(server.getSnapshot("vault-main")?.snapshotId).toBe(snap2.snapshotId);
    expect(server.getSnapshot("vault-main")?.sequence).toBe(1);

    // 6. Even after plugin2 disconnects (reconciliationRequired = true), revoked plugin1 CANNOT reactivate itself
    await closeWsCleanly(plugin2.ws);
    await new Promise((r) => setTimeout(r, 30));

    expect(server.getDiagnostics("vault-main").reconciliationRequired).toBe(
      true,
    );
    expect(server.getStatus("vault-main").pluginConnected).toBe(false);

    // Drain disconnect status broadcast delivered to still-open plugin1 before testing zombie reconciliation
    await new Promise((r) => setTimeout(r, 10));
    const zombieReconcilePromise = new Promise<unknown>((resolve) => {
      const onMsg = (raw: Buffer) => {
        const parsed = JSON.parse(raw.toString("utf8"));
        if ("code" in parsed) {
          plugin1.ws.off("message", onMsg);
          resolve(parsed);
        }
      };
      plugin1.ws.on("message", onMsg);
    });
    plugin1.ws.send(
      JSON.stringify(
        createSyntheticSnapshot({ vaultId: "vault-main", sequence: 1 }),
      ),
    );
    const zombieReconcileErr = ProtocolErrorSchema.parse(
      await zombieReconcilePromise,
    );
    expect(zombieReconcileErr.code).toBe("UNAUTHORIZED");
    expect(server.getSnapshot("vault-main")?.snapshotId).toBe(snap2.snapshotId);

    // 7. A brand new plugin3 reconciles vault-main cleanly
    const plugin3 = await connectAndHandshake(
      address.wsUrl,
      producerToken,
      "obsidian-plugin",
    );
    activeSockets.push(plugin3.ws);

    const snap3 = createSyntheticSnapshot({
      vaultId: "vault-main",
      sequence: 1,
    });
    const ack3 = nextWsJsonMessage(plugin3.ws);
    plugin3.ws.send(JSON.stringify(snap3));
    const status3 = BridgeStatusSchema.parse(await ack3);
    expect(status3.state).toBe("ready");
    expect(status3.pluginConnected).toBe(true);
    expect(status3.lastSnapshotId).toBe(snap3.snapshotId);

    // Verify neither token ever leaked into errors or logs
    const allLogs = JSON.stringify(logSink.entries);
    expect(allLogs).not.toContain(producerToken);
    expect(allLogs).not.toContain(consumerToken);
    expect(JSON.stringify(zombieSnapErr)).not.toContain(producerToken);
    expect(JSON.stringify(zombieSnapErr)).not.toContain(consumerToken);
  });

  it("isolates revocation strictly per Vault so revoking a session on vault-A does not disrupt its production on vault-B", async () => {
    const { server, address } = await startTrackedBridge();
    const token = server.getProducerToken();

    const plugin1 = await connectAndHandshake(
      address.wsUrl,
      token,
      "obsidian-plugin",
    );
    const plugin2 = await connectAndHandshake(
      address.wsUrl,
      token,
      "obsidian-plugin",
    );
    activeSockets.push(plugin1.ws, plugin2.ws);

    // plugin1 owns both vault-A and vault-B
    const snapA1 = createSyntheticSnapshot({ vaultId: "vault-A", sequence: 1 });
    const ackA1 = nextWsJsonMessage(plugin1.ws);
    const bcastA1 = nextWsJsonMessage(plugin2.ws);
    plugin1.ws.send(JSON.stringify(snapA1));
    await ackA1;
    await bcastA1;

    const snapB1 = createSyntheticSnapshot({ vaultId: "vault-B", sequence: 1 });
    const ackB1 = nextWsJsonMessage(plugin1.ws);
    const bcastB1 = nextWsJsonMessage(plugin2.ws);
    plugin1.ws.send(JSON.stringify(snapB1));
    await ackB1;
    await bcastB1;

    // plugin2 takes over ONLY vault-A
    const snapA2 = createSyntheticSnapshot({ vaultId: "vault-A", sequence: 1 });
    const ackA2 = nextWsJsonMessage(plugin2.ws);
    const bcastA2 = nextWsJsonMessage(plugin1.ws);
    plugin2.ws.send(JSON.stringify(snapA2));
    await ackA2;
    await bcastA2;

    // plugin1 is rejected on vault-A
    const errA = nextWsJsonMessage(plugin1.ws);
    plugin1.ws.send(JSON.stringify(createSampleUpsert("vault-A", 2)));
    expect(ProtocolErrorSchema.parse(await errA).code).toBe("UNAUTHORIZED");

    // plugin1 STILL succeeds on vault-B
    const ackB2 = nextWsJsonMessage(plugin1.ws);
    plugin1.ws.send(JSON.stringify(createSampleUpsert("vault-B", 2)));
    const statusB2 = BridgeStatusSchema.parse(await ackB2);
    expect(statusB2.activeVaultId).toBe("vault-B");
    expect(statusB2.lastSequence).toBe(2);
    expect(server.getSnapshot("vault-B")?.assessments).toHaveLength(11);
    expect(server.getSnapshot("vault-A")?.assessments).toHaveLength(10);
  });
});

describe("Mission 005.1 Hardening — Authorization by clientKind", () => {
  it("rejects snapshot and incremental event mutations from desktop-app and web-app clients without altering state", async () => {
    const { server, address } = await startTrackedBridge();
    const producerToken = server.getProducerToken();
    const consumerToken = server.getConsumerToken();

    // Seed valid state from an authorized obsidian-plugin first
    const plugin = await connectAndHandshake(
      address.wsUrl,
      producerToken,
      "obsidian-plugin",
    );
    const initialSnap = createSyntheticSnapshot({
      vaultId: "vault-authz",
      sequence: 1,
    });
    const initAck = nextWsJsonMessage(plugin.ws);
    plugin.ws.send(JSON.stringify(initialSnap));
    await initAck;

    const desktop = await connectAndHandshake(
      address.wsUrl,
      consumerToken,
      "desktop-app",
    );
    const web = await connectAndHandshake(
      address.wsUrl,
      consumerToken,
      "web-app",
    );
    activeSockets.push(plugin.ws, desktop.ws, web.ws);

    for (const [label, clientWs] of [
      ["desktop-app", desktop.ws],
      ["web-app", web.ws],
    ] as const) {
      // Attempt snapshot mutation
      const snapErrPromise = nextWsJsonMessage(clientWs);
      clientWs.send(
        JSON.stringify(
          createSyntheticSnapshot({ vaultId: "vault-authz", sequence: 2 }),
        ),
      );
      const snapErr = ProtocolErrorSchema.parse(await snapErrPromise);
      expect(snapErr.code).toBe("UNAUTHORIZED");
      expect(snapErr.details?.["clientKind"]).toBe(label);
      expect(snapErr.details?.["authenticatedRole"]).toBe("consumer");
      expect(JSON.stringify(snapErr)).not.toContain(producerToken);
      expect(JSON.stringify(snapErr)).not.toContain(consumerToken);

      // Attempt incremental event mutation
      const eventErrPromise = nextWsJsonMessage(clientWs);
      clientWs.send(JSON.stringify(createSampleDelete("vault-authz", 2)));
      const eventErr = ProtocolErrorSchema.parse(await eventErrPromise);
      expect(eventErr.code).toBe("UNAUTHORIZED");
      expect(eventErr.details?.["clientKind"]).toBe(label);
      expect(eventErr.details?.["authenticatedRole"]).toBe("consumer");
      expect(JSON.stringify(eventErr)).not.toContain(producerToken);
      expect(JSON.stringify(eventErr)).not.toContain(consumerToken);
    }

    // Projection remained 100% untouched by consumer mutation attempts
    const snapshot = server.getSnapshot("vault-authz");
    expect(snapshot?.snapshotId).toBe(initialSnap.snapshotId);
    expect(snapshot?.sequence).toBe(1);
    expect(snapshot?.assessments).toHaveLength(10);
  });
});

describe("Mission 005.1 Hardening — Multi-Vault Status Accuracy & Logger Redaction", () => {
  it("returns bridge.status scoped to vault-A when vault-A receives an event while vault-B is the last globally active vault", async () => {
    const { server, address } = await startTrackedBridge();
    const producerToken = server.getProducerToken();
    const consumerToken = server.getConsumerToken();
    const { ws } = await connectAndHandshake(
      address.wsUrl,
      producerToken,
      "obsidian-plugin",
    );
    activeSockets.push(ws);

    // 1. Seed vault-A at sequence 10
    const snapA = createSyntheticSnapshot({
      vaultId: "vault-A",
      vaultName: "alpha",
      sequence: 10,
    });
    const ackA = nextWsJsonMessage(ws);
    ws.send(JSON.stringify(snapA));
    const statusA0 = BridgeStatusSchema.parse(await ackA);
    expect(statusA0.activeVaultId).toBe("vault-A");
    expect(statusA0.lastSequence).toBe(10);

    // 2. Seed vault-B at sequence 1 => vault-B becomes the last globally active vault
    const snapB = createSyntheticSnapshot({
      vaultId: "vault-B",
      vaultName: "beta",
      sequence: 1,
    });
    const ackB = nextWsJsonMessage(ws);
    ws.send(JSON.stringify(snapB));
    const statusB0 = BridgeStatusSchema.parse(await ackB);
    expect(statusB0.activeVaultId).toBe("vault-B");
    expect(statusB0.lastSequence).toBe(1);

    // 3. Send incremental event to vault-A (sequence 11) while vault-B is last active globally
    const eventA = createSampleUpsert("vault-A", 11);
    const eventAckA = nextWsJsonMessage(ws);
    ws.send(JSON.stringify(eventA));
    const confirmedStatusA = BridgeStatusSchema.parse(await eventAckA);

    // Confirmation MUST reflect vault-A, never vault-B
    expect(confirmedStatusA.activeVaultId).toBe("vault-A");
    expect(confirmedStatusA.lastSnapshotId).toBe(snapA.snapshotId);
    expect(confirmedStatusA.lastSequence).toBe(11);
    expect(confirmedStatusA.state).toBe("ready");
    expect(confirmedStatusA.pluginConnected).toBe(true);

    // vault-B remains completely untouched
    expect(server.getSnapshot("vault-B")).toEqual(snapB);
    expect(server.getSnapshot("vault-A")?.assessments).toHaveLength(11);

    // HTTP /status?vaultId=... also returns independent per-vault statuses
    const httpStatusA = await sendRawHttpRequest({
      port: address.port,
      path: "/status?vaultId=vault-A",
      headers: { Authorization: `Bearer ${consumerToken}` },
    });
    const httpStatusB = await sendRawHttpRequest({
      port: address.port,
      path: "/status?vaultId=vault-B",
      headers: { Authorization: `Bearer ${consumerToken}` },
    });

    expect(httpStatusA.statusCode).toBe(200);
    expect(httpStatusB.statusCode).toBe(200);
    expect(BridgeStatusSchema.parse(httpStatusA.json)).toMatchObject({
      activeVaultId: "vault-A",
      lastSequence: 11,
      lastSnapshotId: snapA.snapshotId,
    });
    expect(BridgeStatusSchema.parse(httpStatusB.json)).toMatchObject({
      activeVaultId: "vault-B",
      lastSequence: 1,
      lastSnapshotId: snapB.snapshotId,
    });
  });

  it("redacts raw secret tokens and sensitive keys directly in BridgeLogger entries", () => {
    const secret = "SuperSecret256BitTokenValueForRedactionUnitTest_0123456789";
    const sink = new MemoryLogSink();
    const logger = new BridgeLogger(secret, sink, () => 1733785200000);

    logger.warn(
      "security.test",
      `Rejected header Bearer ${secret} from client`,
      {
        authorization: `Bearer ${secret}`,
        token: secret,
        nested: {
          raw: `embedded ${secret} value`,
          secretKey: "should-be-masked",
        },
        items: [`arr-${secret}`, "safe-item"],
      },
    );

    expect(sink.entries).toHaveLength(1);
    const serialized = JSON.stringify(sink.entries[0]);
    expect(serialized).not.toContain(secret);
    expect(sink.entries[0]?.message).toBe(
      "Rejected header Bearer [REDACTED] from client",
    );
    expect(sink.entries[0]?.context).toEqual({
      authorization: "[REDACTED]",
      token: "[REDACTED]",
      nested: {
        raw: "embedded [REDACTED] value",
        secretKey: "[REDACTED]",
      },
      items: ["arr-[REDACTED]", "safe-item"],
    });
  });
});
