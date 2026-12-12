import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import {
  LocalBridgeServer,
  VaultStateStore,
  createLocalBridgeServer,
} from "../src/index.js";
import {
  closeWsCleanly,
  connectAndHandshake,
  createSyntheticSnapshot,
  nextWsJsonMessage,
  sendRawHttpRequest,
} from "./test-helpers.js";

const activeServers: LocalBridgeServer[] = [];

afterEach(async () => {
  while (activeServers.length > 0) {
    const server = activeServers.pop();
    if (server !== undefined) {
      await server.stop();
    }
  }
});

describe("Local Bridge State Management, Monotonicity, and Isolation", () => {
  it("accepts valid snapshot, preserves state when an invalid snapshot arrives, and enforces monotonic sequence", () => {
    const store = new VaultStateStore({ referenceDate: "2026-12-09" });
    const snap1 = createSyntheticSnapshot({ sequence: 1 });

    const res1 = store.applySnapshot(snap1, "session-1");
    expect(res1.accepted).toBe(true);
    expect(res1.duplicate).toBe(false);
    expect(store.getSnapshot("synthetic-vault-01")).toEqual(snap1);

    // Invalid snapshot MUST NOT mutate existing projection
    const invalidRes = store.applySnapshot(
      { type: "vault.snapshot", vault: null },
      "session-1",
    );
    expect(invalidRes.accepted).toBe(false);
    expect(invalidRes.error?.code).toBe("INVALID_MESSAGE");
    expect(store.getSnapshot("synthetic-vault-01")).toEqual(snap1);

    // Strictly higher sequence accepted
    const snap2 = createSyntheticSnapshot({ sequence: 2 });
    const res2 = store.applySnapshot(snap2, "session-1");
    expect(res2.accepted).toBe(true);
    expect(store.getSnapshot("synthetic-vault-01")?.snapshotId).toBe(
      snap2.snapshotId,
    );

    // Out-of-order snapshot (lower sequence, new snapshotId) rejected in active session
    const outOfOrder = createSyntheticSnapshot({ sequence: 1 });
    const res3 = store.applySnapshot(outOfOrder, "session-1");
    expect(res3.accepted).toBe(false);
    expect(res3.error?.code).toBe("CONFLICT_VERSION_MISMATCH");
    expect(store.getSnapshot("synthetic-vault-01")?.snapshotId).toBe(
      snap2.snapshotId,
    );
  });

  it("distinguishes an idempotent duplicate snapshot from a conflicting snapshotId reuse", () => {
    const store = new VaultStateStore({ referenceDate: "2026-12-09" });
    const snap1 = createSyntheticSnapshot({ sequence: 3 });

    expect(store.applySnapshot(snap1, "session-1").accepted).toBe(true);

    // Exact duplicate (same snapshotId, sequence, payload) => idempotent no-op
    const dupRes = store.applySnapshot(snap1, "session-1");
    expect(dupRes.accepted).toBe(true);
    expect(dupRes.duplicate).toBe(true);
    expect(
      store.getDiagnostics("synthetic-vault-01").counters.duplicatesIgnored,
    ).toBe(1);

    // Reusing same snapshotId with altered payload => rejected conflict
    const tampered = {
      ...snap1,
      messageId: randomUUID(),
      courses: [],
    };
    const conflictRes = store.applySnapshot(tampered, "session-1");
    expect(conflictRes.accepted).toBe(false);
    expect(conflictRes.error?.code).toBe("CONFLICT_VERSION_MISMATCH");
    expect(store.getSnapshot("synthetic-vault-01")?.courses).toHaveLength(6);
  });

  it("isolates projections and sequence counters independently across distinct Vault contexts", async () => {
    const server = createLocalBridgeServer({
      port: 0,
      heartbeatIntervalMs: 0,
      producerSessionFilePath: false,
    });
    activeServers.push(server);
    const address = await server.start();
    const producerToken = server.getProducerToken();
    const consumerToken = server.getConsumerToken();

    const { ws } = await connectAndHandshake(address.wsUrl, producerToken);
    try {
      const vaultASnap = createSyntheticSnapshot({
        vaultId: "vault-alpha",
        vaultName: "alpha",
        sequence: 10,
      });
      const vaultBSnap = createSyntheticSnapshot({
        vaultId: "vault-beta",
        vaultName: "beta",
        sequence: 1,
      });

      const ackA = nextWsJsonMessage(ws);
      ws.send(JSON.stringify(vaultASnap));
      await ackA;

      const ackB = nextWsJsonMessage(ws);
      ws.send(JSON.stringify(vaultBSnap));
      await ackB;

      const resA = await sendRawHttpRequest({
        port: address.port,
        path: "/snapshot?vaultId=vault-alpha",
        headers: { Authorization: `Bearer ${consumerToken}` },
      });
      const resB = await sendRawHttpRequest({
        port: address.port,
        path: "/snapshot?vaultId=vault-beta",
        headers: { Authorization: `Bearer ${consumerToken}` },
      });

      expect(resA.statusCode).toBe(200);
      expect(resB.statusCode).toBe(200);
      expect(resA.json).toEqual(vaultASnap);
      expect(resB.json).toEqual(vaultBSnap);

      const diagA = await sendRawHttpRequest({
        port: address.port,
        path: "/diagnostics?vaultId=vault-alpha",
        headers: { Authorization: `Bearer ${consumerToken}` },
      });
      expect(diagA.json).toMatchObject({
        vaultId: "vault-alpha",
        lastSequence: 10,
        knownVaultIds: ["vault-alpha", "vault-beta"],
      });
    } finally {
      await closeWsCleanly(ws);
    }
  });

  it("reconstructs state cleanly after a full Local Bridge restart without retaining phantom data", async () => {
    const bridge1 = createLocalBridgeServer({
      port: 0,
      heartbeatIntervalMs: 0,
      producerSessionFilePath: false,
    });
    activeServers.push(bridge1);
    const addr1 = await bridge1.start();

    const client1 = await connectAndHandshake(
      addr1.wsUrl,
      bridge1.getProducerToken(),
    );
    const snapBeforeRestart = createSyntheticSnapshot({ sequence: 4 });
    const ack1 = nextWsJsonMessage(client1.ws);
    client1.ws.send(JSON.stringify(snapBeforeRestart));
    await ack1;
    expect(bridge1.getSnapshot()?.snapshotId).toBe(snapBeforeRestart.snapshotId);

    // Full restart: stop bridge1, launch fresh bridge2
    await closeWsCleanly(client1.ws);
    await bridge1.stop();

    const bridge2 = createLocalBridgeServer({
      port: 0,
      heartbeatIntervalMs: 0,
      producerSessionFilePath: false,
    });
    activeServers.push(bridge2);
    const addr2 = await bridge2.start();
    const producerToken2 = bridge2.getProducerToken();
    const consumerToken2 = bridge2.getConsumerToken();

    // Fresh bridge has zero stale/invented data
    const beforeRecovery = await sendRawHttpRequest({
      port: addr2.port,
      path: "/snapshot",
      headers: { Authorization: `Bearer ${consumerToken2}` },
    });
    expect(beforeRecovery.statusCode).toBe(404);

    // Plugin reconnects to restarted bridge and pushes a fresh snapshot
    const client2 = await connectAndHandshake(addr2.wsUrl, producerToken2);
    try {
      const snapAfterRestart = createSyntheticSnapshot({ sequence: 1 });
      const ack2 = nextWsJsonMessage(client2.ws);
      client2.ws.send(JSON.stringify(snapAfterRestart));
      await ack2;

      const recovered = await sendRawHttpRequest({
        port: addr2.port,
        path: "/snapshot",
        headers: { Authorization: `Bearer ${consumerToken2}` },
      });
      expect(recovered.statusCode).toBe(200);
      expect(recovered.json).toEqual(snapAfterRestart);
    } finally {
      await closeWsCleanly(client2.ws);
    }
  });
});
