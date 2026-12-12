import { randomUUID } from "node:crypto";
import {
  BridgeStatusSchema,
  PROTOCOL_VERSION,
  ProtocolErrorSchema,
  type NoteDeleted,
  type NoteRenamed,
  type NoteUpserted,
} from "@academic-os/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { LocalBridgeServer, createLocalBridgeServer } from "../src/index.js";
import {
  closeWsCleanly,
  connectAndHandshake,
  createSyntheticSnapshot,
  nextWsJsonMessage,
} from "./test-helpers.js";

const VALID_HASH = "c".repeat(64);
const activeServers: LocalBridgeServer[] = [];
const activeSockets: WebSocket[] = [];

async function startTrackedBridge() {
  const server = createLocalBridgeServer({
    port: 0,
    heartbeatIntervalMs: 0,
    referenceDate: "2026-12-09",
    producerSessionFilePath: false,
  });
  activeServers.push(server);
  const address = await server.start();
  return { server, address };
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

describe("Local Bridge Incremental Events and Reconciliation", () => {
  it("applies valid NoteUpserted, NoteRenamed (same folder), and NoteDeleted events atomically and broadcasts to subscribers", async () => {
    const { server, address } = await startTrackedBridge();
    const producerToken = server.getProducerToken();
    const consumerToken = server.getConsumerToken();

    const plugin = await connectAndHandshake(
      address.wsUrl,
      producerToken,
      "obsidian-plugin",
    );
    const subscriber = await connectAndHandshake(
      address.wsUrl,
      consumerToken,
      "desktop-app",
    );
    activeSockets.push(plugin.ws, subscriber.ws);

    // 1. Seed initial snapshot (sequence 1)
    const initial = createSyntheticSnapshot({ sequence: 1 });
    const snapAck = nextWsJsonMessage(plugin.ws);
    const subStatus1 = nextWsJsonMessage(subscriber.ws);
    plugin.ws.send(JSON.stringify(initial));
    await snapAck;
    await subStatus1;

    expect(server.getSnapshot()?.assessments).toHaveLength(10);

    // 2. Valid NoteUpserted adds second assessment in gestão (50% + 50% = 100%)
    const upserted: NoteUpserted = {
      type: "note.upserted",
      protocolVersion: PROTOCOL_VERSION,
      messageId: randomUUID(),
      timestamp: "2026-12-09T23:05:00.000Z",
      vaultId: "synthetic-vault-01",
      sequence: 2,
      notePath: "gestão/trabalho final exemplo 50%.md",
      title: "trabalho final exemplo 50%",
      courseId: "gestão",
      contentHash: VALID_HASH,
      modifiedAt: "2026-12-09T23:05:00.000Z",
      frontmatter: {
        cadeira: "gestão",
        data_avaliacao: "2027-01-20",
        peso: "50%",
        nota: null,
      },
      tags: [],
    };

    const upsertAck = nextWsJsonMessage(plugin.ws);
    const subEventPromise = nextWsJsonMessage(subscriber.ws);
    plugin.ws.send(JSON.stringify(upserted));

    const status2 = BridgeStatusSchema.parse(await upsertAck);
    expect(status2.lastSequence).toBe(2);
    expect(await subEventPromise).toEqual(upserted);
    expect(server.getSnapshot()?.assessments).toHaveLength(11);

    const gestaoWeight = server
      .getDiagnostics()
      .courseWeightSummaries.find((s) => s.courseId === "gestão");
    expect(gestaoWeight?.totalWeightPercent).toBe(100);
    expect(gestaoWeight?.status).toBe("complete");

    // 3. Valid same-folder NoteRenamed updates notePath and title
    const renamed: NoteRenamed = {
      type: "note.renamed",
      protocolVersion: PROTOCOL_VERSION,
      messageId: randomUUID(),
      timestamp: "2026-12-09T23:06:00.000Z",
      vaultId: "synthetic-vault-01",
      sequence: 3,
      oldPath: "gestão/trabalho final exemplo 50%.md",
      newPath: "gestão/projeto final exemplo 50%.md",
      contentHash: VALID_HASH,
    };

    const renameAck = nextWsJsonMessage(plugin.ws);
    plugin.ws.send(JSON.stringify(renamed));
    const status3 = BridgeStatusSchema.parse(await renameAck);
    expect(status3.lastSequence).toBe(3);
    expect(
      server
        .getSnapshot()
        ?.assessments.some(
          (a) => a.notePath === "gestão/projeto final exemplo 50%.md",
        ),
    ).toBe(true);

    // 4. Valid NoteDeleted removes assessment cleanly
    const deleted: NoteDeleted = {
      type: "note.deleted",
      protocolVersion: PROTOCOL_VERSION,
      messageId: randomUUID(),
      timestamp: "2026-12-09T23:07:00.000Z",
      vaultId: "synthetic-vault-01",
      sequence: 4,
      notePath: "gestão/projeto final exemplo 50%.md",
      previousContentHash: VALID_HASH,
    };

    const deleteAck = nextWsJsonMessage(plugin.ws);
    plugin.ws.send(JSON.stringify(deleted));
    const status4 = BridgeStatusSchema.parse(await deleteAck);
    expect(status4.lastSequence).toBe(4);
    expect(server.getSnapshot()?.assessments).toHaveLength(10);
  });

  it("rejects invalid events, ignores duplicate events idempotently, and handles out-of-order gaps with snapshot reconciliation", async () => {
    const { server, address } = await startTrackedBridge();
    const token = server.getProducerToken();
    const { ws } = await connectAndHandshake(address.wsUrl, token);
    activeSockets.push(ws);

    // Seed snapshot at sequence 1
    const initial = createSyntheticSnapshot({ sequence: 1 });
    const snapAck = nextWsJsonMessage(ws);
    ws.send(JSON.stringify(initial));
    await snapAck;

    // 1. Invalid event (identical oldPath/newPath) rejected without mutating state
    const invalidRenamePromise = nextWsJsonMessage(ws);
    ws.send(
      JSON.stringify({
        type: "note.renamed",
        protocolVersion: PROTOCOL_VERSION,
        messageId: randomUUID(),
        timestamp: "2026-12-09T23:10:00.000Z",
        vaultId: "synthetic-vault-01",
        sequence: 2,
        oldPath: "gestão/igual.md",
        newPath: "gestão/igual.md",
      }),
    );
    const invalidErr = ProtocolErrorSchema.parse(await invalidRenamePromise);
    expect(invalidErr.code).toBe("INVALID_MESSAGE");
    expect(server.getStatus().lastSequence).toBe(1);

    // 2. Apply valid event (sequence 2) then resend exact duplicate messageId
    const deleteEvent: NoteDeleted = {
      type: "note.deleted",
      protocolVersion: PROTOCOL_VERSION,
      messageId: randomUUID(),
      timestamp: "2026-12-09T23:11:00.000Z",
      vaultId: "synthetic-vault-01",
      sequence: 2,
      notePath: "gestão/frequência exemplo 50%.md",
    };

    const ack2 = nextWsJsonMessage(ws);
    ws.send(JSON.stringify(deleteEvent));
    await ack2;
    expect(server.getSnapshot()?.assessments).toHaveLength(9);

    const dupAck = nextWsJsonMessage(ws);
    ws.send(JSON.stringify(deleteEvent));
    const dupStatus = BridgeStatusSchema.parse(await dupAck);
    expect(dupStatus.lastSequence).toBe(2);
    expect(server.getDiagnostics().counters.duplicatesIgnored).toBe(1);

    // 3. Stale out-of-order event (sequence 1 < expected 3) rejected without mutating state
    const stalePromise = nextWsJsonMessage(ws);
    ws.send(
      JSON.stringify({
        ...deleteEvent,
        messageId: randomUUID(),
        sequence: 1,
      }),
    );
    const staleErr = ProtocolErrorSchema.parse(await stalePromise);
    expect(staleErr.code).toBe("CONFLICT_VERSION_MISMATCH");
    expect(server.getStatus().lastSequence).toBe(2);

    // 4. Sequence gap (sequence 5 when expected 3) rejected and marks reconciliation required
    const gapPromise = nextWsJsonMessage(ws);
    ws.send(
      JSON.stringify({
        ...deleteEvent,
        messageId: randomUUID(),
        sequence: 5,
      }),
    );
    const gapErr = ProtocolErrorSchema.parse(await gapPromise);
    expect(gapErr.code).toBe("CONFLICT_VERSION_MISMATCH");
    expect(server.getStatus().state).toBe("degraded");
    expect(server.getDiagnostics().reconciliationRequired).toBe(true);

    // 5. Reconcile via fresh VaultSnapshot => returns to ready & accepts subsequent events
    const reconciledSnap = createSyntheticSnapshot({ sequence: 6 });
    const reconcileAck = nextWsJsonMessage(ws);
    ws.send(JSON.stringify(reconciledSnap));
    const readyStatus = BridgeStatusSchema.parse(await reconcileAck);

    expect(readyStatus.state).toBe("ready");
    expect(readyStatus.lastSequence).toBe(6);
    expect(server.getDiagnostics().reconciliationRequired).toBe(false);
    expect(server.getSnapshot()?.assessments).toHaveLength(10);
  });

  it("flags cross-folder NoteRenamed as requiring snapshot reconciliation instead of guessing metadata", async () => {
    const { server, address } = await startTrackedBridge();
    const { ws } = await connectAndHandshake(
      address.wsUrl,
      server.getProducerToken(),
    );
    activeSockets.push(ws);

    const snapAck = nextWsJsonMessage(ws);
    ws.send(JSON.stringify(createSyntheticSnapshot({ sequence: 1 })));
    await snapAck;

    const crossFolderRename: NoteRenamed = {
      type: "note.renamed",
      protocolVersion: PROTOCOL_VERSION,
      messageId: randomUUID(),
      timestamp: "2026-12-09T23:12:00.000Z",
      vaultId: "synthetic-vault-01",
      sequence: 2,
      oldPath: "gestão/frequência exemplo 50%.md",
      newPath: "Templates/frequência exemplo 50%.md",
    };

    const ack = nextWsJsonMessage(ws);
    ws.send(JSON.stringify(crossFolderRename));
    const status = BridgeStatusSchema.parse(await ack);

    expect(status.state).toBe("degraded");
    expect(server.getDiagnostics().reconciliationRequired).toBe(true);
    expect(server.getDiagnostics().bridgeDiagnostics).toContainEqual(
      expect.objectContaining({
        code: "CROSS_FOLDER_RENAME_REQUIRES_SNAPSHOT",
      }),
    );
  });
});
