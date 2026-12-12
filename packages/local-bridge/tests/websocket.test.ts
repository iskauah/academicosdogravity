import { randomUUID } from "node:crypto";
import {
  BridgeStatusSchema,
  HandshakeResponseSchema,
  ProtocolErrorSchema,
} from "@academic-os/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { LocalBridgeServer, createLocalBridgeServer } from "../src/index.js";
import {
  closeWsCleanly,
  connectAndHandshake,
  createHandshakeRequest,
  createSyntheticSnapshot,
  nextWsJsonMessage,
  openAuthenticatedWs,
  sendRawHttpRequest,
} from "./test-helpers.js";

const activeServers: LocalBridgeServer[] = [];
const activeSockets: WebSocket[] = [];

async function startTrackedBridge(
  options?: ConstructorParameters<typeof LocalBridgeServer>[0],
) {
  const server = createLocalBridgeServer({
    port: 0,
    heartbeatIntervalMs: 0,
    producerSessionFilePath: false,
    ...options,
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

describe("Local Bridge WebSocket Protocol and Lifecycle", () => {
  it("rejects unauthenticated upgrades and disallowed Origins during WebSocket handshake", async () => {
    const { server, address } = await startTrackedBridge();

    const readUpgradeRejection = (
      headers?: Readonly<Record<string, string>>,
    ): Promise<{ readonly statusCode: number; readonly json: unknown }> =>
      new Promise((resolve) => {
        const ws = new WebSocket(
          address.wsUrl,
          headers !== undefined ? { headers } : undefined,
        );
        ws.on("error", () => undefined);
        ws.once("unexpected-response", (_req, res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            resolve({
              statusCode: res.statusCode ?? 0,
              json: JSON.parse(text),
            });
          });
        });
      });

    const noAuth = await readUpgradeRejection();
    expect(noAuth.statusCode).toBe(401);
    expect(ProtocolErrorSchema.parse(noAuth.json).code).toBe("UNAUTHORIZED");

    const forbiddenOrigin = await readUpgradeRejection({
      Authorization: `Bearer ${server.getProducerToken()}`,
      Origin: "https://untrusted.example",
    });
    expect(forbiddenOrigin.statusCode).toBe(403);
    expect(ProtocolErrorSchema.parse(forbiddenOrigin.json).code).toBe(
      "FORBIDDEN_ORIGIN",
    );
  });

  it("completes authenticated v1.0.0 handshake and accepts valid VaultSnapshot over WebSocket", async () => {
    const { server, address } = await startTrackedBridge();
    const { ws, response } = await connectAndHandshake(
      address.wsUrl,
      server.getProducerToken(),
      "obsidian-plugin",
    );
    activeSockets.push(ws);

    const parsedHandshake = HandshakeResponseSchema.parse(response);
    expect(parsedHandshake.status).toBe("accepted");
    expect(server.getStatus().pluginConnected).toBe(true);

    const snapshot = createSyntheticSnapshot({ sequence: 1 });
    const statusReplyPromise = nextWsJsonMessage(ws);
    ws.send(JSON.stringify(snapshot));
    const statusReply = BridgeStatusSchema.parse(await statusReplyPromise);

    expect(statusReply.state).toBe("ready");
    expect(statusReply.pluginConnected).toBe(true);
    expect(statusReply.lastSnapshotId).toBe(snapshot.snapshotId);
    expect(statusReply.lastSequence).toBe(1);

    // Same snapshot is immediately readable over authenticated HTTP
    const httpSnap = await sendRawHttpRequest({
      port: address.port,
      path: "/snapshot",
      headers: { Authorization: `Bearer ${server.getConsumerToken()}` },
    });
    expect(httpSnap.statusCode).toBe(200);
    expect(httpSnap.json).toEqual(snapshot);
  });

  it("rejects incompatible protocol versions during handshake and closes connection", async () => {
    const { server, address } = await startTrackedBridge();
    const ws = await openAuthenticatedWs(
      address.wsUrl,
      server.getProducerToken(),
    );
    activeSockets.push(ws);

    const replyPromise = nextWsJsonMessage(ws);
    const closePromise = new Promise<number>((resolve) => {
      ws.once("close", (code) => resolve(code));
    });

    ws.send(JSON.stringify(createHandshakeRequest({ protocolVersion: "2.0.0" })));

    const reply = HandshakeResponseSchema.parse(await replyPromise);
    expect(reply.status).toBe("rejected");
    if (reply.status === "rejected") {
      expect(reply.error.code).toBe("PROTOCOL_VERSION_INCOMPATIBLE");
      expect(reply.supportedProtocolVersions).toEqual(["1.0.0"]);
    }

    expect(await closePromise).toBe(1008);
  });

  it("rejects malformed JSON, invalid messages, and incompatible post-handshake versions without crashing", async () => {
    const { server, address } = await startTrackedBridge();
    const { ws } = await connectAndHandshake(
      address.wsUrl,
      server.getProducerToken(),
    );
    activeSockets.push(ws);

    // Malformed JSON
    const badJsonPromise = nextWsJsonMessage(ws);
    ws.send("{not-json");
    const badJsonError = ProtocolErrorSchema.parse(await badJsonPromise);
    expect(badJsonError.code).toBe("INVALID_MESSAGE");

    // Invalid schema payload
    const badSchemaPromise = nextWsJsonMessage(ws);
    ws.send(JSON.stringify({ type: "vault.snapshot", broken: true }));
    const badSchemaError = ProtocolErrorSchema.parse(await badSchemaPromise);
    expect(badSchemaError.code).toBe("INVALID_MESSAGE");

    // Incompatible version after handshake
    const badVersionPromise = nextWsJsonMessage(ws);
    ws.send(
      JSON.stringify({
        type: "note.deleted",
        protocolVersion: "2.0.0",
        messageId: randomUUID(),
        timestamp: "2026-12-09T23:00:00.000Z",
        vaultId: "synthetic-vault-01",
        sequence: 2,
        notePath: "gestão/x.md",
      }),
    );
    const badVersionError = ProtocolErrorSchema.parse(await badVersionPromise);
    expect(badVersionError.code).toBe("PROTOCOL_VERSION_INCOMPATIBLE");
  });

  it("handles disconnect, marks reconciliation required, and recovers cleanly on reconnect with a new snapshot", async () => {
    const { server, address } = await startTrackedBridge();
    const token = server.getProducerToken();

    const first = await connectAndHandshake(address.wsUrl, token);
    const snap1 = createSyntheticSnapshot({ sequence: 5 });
    const ack1 = nextWsJsonMessage(first.ws);
    first.ws.send(JSON.stringify(snap1));
    await ack1;

    // Simulate plugin disconnect
    await closeWsCleanly(first.ws);
    await new Promise((r) => setTimeout(r, 30));

    const statusAfterDrop = server.getStatus();
    expect(statusAfterDrop.pluginConnected).toBe(false);
    expect(statusAfterDrop.state).toBe("degraded");
    expect(server.getDiagnostics().reconciliationRequired).toBe(true);

    // Reconnect and send a fresh reconciliation snapshot (sequence may restart at 1)
    const second = await connectAndHandshake(address.wsUrl, token);
    activeSockets.push(second.ws);

    const snap2 = createSyntheticSnapshot({ sequence: 1 });
    const ack2 = nextWsJsonMessage(second.ws);
    second.ws.send(JSON.stringify(snap2));
    const reconciledStatus = BridgeStatusSchema.parse(await ack2);

    expect(reconciledStatus.state).toBe("ready");
    expect(reconciledStatus.pluginConnected).toBe(true);
    expect(reconciledStatus.lastSnapshotId).toBe(snap2.snapshotId);
    expect(reconciledStatus.lastSequence).toBe(1);
    expect(server.getDiagnostics().reconciliationRequired).toBe(false);
  });

  it("terminates dead sockets via heartbeat when pong is not received", async () => {
    const { server, address } = await startTrackedBridge({
      heartbeatIntervalMs: 40,
    });
    const { ws } = await connectAndHandshake(
      address.wsUrl,
      server.getProducerToken(),
    );
    activeSockets.push(ws);

    // Suppress automatic pong responses on the client to simulate a half-open dead peer
    ws.pong = () => undefined;

    const closed = await new Promise<boolean>((resolve) => {
      const timeout = setTimeout(() => resolve(false), 1500);
      ws.once("close", () => {
        clearTimeout(timeout);
        resolve(true);
      });
    });

    expect(closed).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(server.getStatus().pluginConnected).toBe(false);
  });
});
