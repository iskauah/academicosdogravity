import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import {
  HandshakeResponseSchema,
  PROTOCOL_VERSION,
  ProtocolErrorSchema,
  type ClientKind,
} from "@academic-os/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import {
  BridgeLogger,
  BridgeSecurityGuard,
  LocalBridgeServer,
  createLocalBridgeServer,
} from "../src/index.js";
import {
  MemoryLogSink,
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
    referenceDate: "2026-12-09",
    producerSessionFilePath: false,
    ...options,
  });
  activeServers.push(server);
  const address = await server.start();
  return { server, address };
}

async function attemptHandshake(options: {
  readonly wsUrl: string;
  readonly token: string;
  readonly clientKind: ClientKind;
  readonly origin?: string;
}): Promise<{
  readonly ws: WebSocket;
  readonly response: ReturnType<typeof HandshakeResponseSchema.parse>;
  readonly closeCode?: number;
}> {
  const ws = await openAuthenticatedWs(
    options.wsUrl,
    options.token,
    options.origin !== undefined ? { Origin: options.origin } : undefined,
  );
  activeSockets.push(ws);

  const replyPromise = nextWsJsonMessage(ws);
  const closePromise = new Promise<number>((resolve) => {
    ws.once("close", (code) => resolve(code));
  });

  ws.send(
    JSON.stringify(
      createHandshakeRequest({ clientKind: options.clientKind }),
    ),
  );

  const response = HandshakeResponseSchema.parse(await replyPromise);
  if (response.status === "rejected") {
    const closeCode = await closePromise;
    return { ws, response, closeCode };
  }

  return { ws, response };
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

describe("Mission 005.3 — Role-Based Credentials & Handshake Matrix", () => {
  it("generates two distinct 256-bit tokens and resolves server-derived roles without leaking credentials", () => {
    const server = createLocalBridgeServer({
      port: 0,
      heartbeatIntervalMs: 0,
      producerSessionFilePath: false,
    });
    const producerToken = server.getProducerToken();
    const consumerToken = server.getConsumerToken();

    expect(producerToken).not.toBe(consumerToken);
    expect(producerToken.length).toBeGreaterThanOrEqual(43);
    expect(consumerToken.length).toBeGreaterThanOrEqual(43);

    const guard = new BridgeSecurityGuard({
      producerToken,
      consumerToken,
      consumerAllowedOrigins: ["http://127.0.0.1:5173"],
    });

    const producerCheck = guard.verifyRequest(
      {
        headers: {
          host: "127.0.0.1:47821",
          authorization: `Bearer ${producerToken}`,
        },
      } as IncomingMessage,
      47821,
    );
    expect(producerCheck).toEqual({ ok: true, role: "producer" });
    expect(JSON.stringify(producerCheck)).not.toContain(producerToken);

    const consumerCheck = guard.verifyRequest(
      {
        headers: {
          host: "127.0.0.1:47821",
          origin: "http://127.0.0.1:5173",
          authorization: `Bearer ${consumerToken}`,
        },
      } as IncomingMessage,
      47821,
    );
    expect(consumerCheck).toEqual({ ok: true, role: "consumer" });
    expect(JSON.stringify(consumerCheck)).not.toContain(consumerToken);

    // Rejects http/https web origins in producerAllowedOrigins at configuration time
    expect(
      () =>
        new BridgeSecurityGuard({
          producerToken,
          consumerToken,
          producerAllowedOrigins: ["http://127.0.0.1:5173"],
        }),
    ).toThrow(/Web origin/i);
  });

  it("enforces the complete authenticatedRole <-> clientKind handshake matrix and blocks spoofing", async () => {
    const logSink = new MemoryLogSink();
    const { server, address } = await startTrackedBridge({
      logSink,
      consumerAllowedOrigins: ["http://127.0.0.1:5173"],
    });
    const producerToken = server.getProducerToken();
    const consumerToken = server.getConsumerToken();

    const matrix: ReadonlyArray<{
      readonly label: string;
      readonly token: string;
      readonly expectedRole: "producer" | "consumer";
      readonly clientKind: ClientKind;
      readonly shouldAccept: boolean;
      readonly origin?: string;
    }> = [
      {
        label: "producer + obsidian-plugin => ACCEPT",
        token: producerToken,
        expectedRole: "producer",
        clientKind: "obsidian-plugin",
        shouldAccept: true,
        origin: "app://obsidian.md",
      },
      {
        label: "producer + desktop-app => REJECT",
        token: producerToken,
        expectedRole: "producer",
        clientKind: "desktop-app",
        shouldAccept: false,
      },
      {
        label: "producer + web-app => REJECT",
        token: producerToken,
        expectedRole: "producer",
        clientKind: "web-app",
        shouldAccept: false,
      },
      {
        label: "consumer + desktop-app => ACCEPT",
        token: consumerToken,
        expectedRole: "consumer",
        clientKind: "desktop-app",
        shouldAccept: true,
      },
      {
        label: "consumer + web-app => ACCEPT",
        token: consumerToken,
        expectedRole: "consumer",
        clientKind: "web-app",
        shouldAccept: true,
        origin: "http://127.0.0.1:5173",
      },
      {
        label: "consumer + obsidian-plugin (SPOOFING) => REJECT",
        token: consumerToken,
        expectedRole: "consumer",
        clientKind: "obsidian-plugin",
        shouldAccept: false,
        origin: "http://127.0.0.1:5173",
      },
      {
        label: "producer + local-bridge => REJECT",
        token: producerToken,
        expectedRole: "producer",
        clientKind: "local-bridge",
        shouldAccept: false,
      },
      {
        label: "consumer + local-bridge => REJECT",
        token: consumerToken,
        expectedRole: "consumer",
        clientKind: "local-bridge",
        shouldAccept: false,
      },
    ];

    for (const row of matrix) {
      const outcome = await attemptHandshake({
        wsUrl: address.wsUrl,
        token: row.token,
        clientKind: row.clientKind,
        ...(row.origin !== undefined ? { origin: row.origin } : {}),
      });

      if (row.shouldAccept) {
        expect(outcome.response.status, row.label).toBe("accepted");
      } else {
        expect(outcome.response.status, row.label).toBe("rejected");
        if (outcome.response.status === "rejected") {
          expect(outcome.response.error.code, row.label).toBe("UNAUTHORIZED");
          expect(
            outcome.response.error.details?.["authenticatedRole"],
            row.label,
          ).toBe(row.expectedRole);
          expect(
            outcome.response.error.details?.["clientKind"],
            row.label,
          ).toBe(row.clientKind);
        }
        expect(outcome.closeCode, row.label).toBe(1008);
      }
    }

    // Neither secret token leaked in any log entry
    const serializedLogs = JSON.stringify(logSink.entries);
    expect(serializedLogs).not.toContain(producerToken);
    expect(serializedLogs).not.toContain(consumerToken);
  });

  it("prevents a handshaked consumer from escalating role via a second handshake or mutating state", async () => {
    const { server, address } = await startTrackedBridge();
    const producerToken = server.getProducerToken();
    const consumerToken = server.getConsumerToken();

    // Seed projection using legitimate producer
    const plugin = await connectAndHandshake(
      address.wsUrl,
      producerToken,
      "obsidian-plugin",
    );
    const snap = createSyntheticSnapshot({
      vaultId: "vault-immutable-role",
      sequence: 1,
    });
    const ack = nextWsJsonMessage(plugin.ws);
    plugin.ws.send(JSON.stringify(snap));
    await ack;

    // Legitimate consumer session attempts to re-handshake as obsidian-plugin
    const consumer = await connectAndHandshake(
      address.wsUrl,
      consumerToken,
      "desktop-app",
    );
    activeSockets.push(plugin.ws, consumer.ws);

    const rehandshakeErrPromise = nextWsJsonMessage(consumer.ws);
    consumer.ws.send(
      JSON.stringify(
        createHandshakeRequest({ clientKind: "obsidian-plugin" }),
      ),
    );
    const rehandshakeErr = ProtocolErrorSchema.parse(
      await rehandshakeErrPromise,
    );
    expect(rehandshakeErr.code).toBe("INVALID_MESSAGE");

    // Consumer still cannot submit snapshots or incremental events
    const snapErrPromise = nextWsJsonMessage(consumer.ws);
    consumer.ws.send(
      JSON.stringify(
        createSyntheticSnapshot({
          vaultId: "vault-immutable-role",
          sequence: 2,
        }),
      ),
    );
    const snapErr = ProtocolErrorSchema.parse(await snapErrPromise);
    expect(snapErr.code).toBe("UNAUTHORIZED");
    expect(snapErr.details?.["authenticatedRole"]).toBe("consumer");

    const eventErrPromise = nextWsJsonMessage(consumer.ws);
    consumer.ws.send(
      JSON.stringify({
        type: "note.deleted",
        protocolVersion: PROTOCOL_VERSION,
        messageId: randomUUID(),
        timestamp: "2026-12-09T23:30:00.000Z",
        vaultId: "vault-immutable-role",
        sequence: 2,
        notePath: "gestão/frequência exemplo 50%.md",
      }),
    );
    const eventErr = ProtocolErrorSchema.parse(await eventErrPromise);
    expect(eventErr.code).toBe("UNAUTHORIZED");
    expect(eventErr.details?.["authenticatedRole"]).toBe("consumer");

    // State remains completely intact
    expect(server.getSnapshot("vault-immutable-role")?.snapshotId).toBe(
      snap.snapshotId,
    );
    expect(server.getSnapshot("vault-immutable-role")?.assessments).toHaveLength(
      10,
    );
  });

  it("blocks Web Origins allowed for consumers from opening producer sessions while allowing native producer without Origin", async () => {
    const { server, address } = await startTrackedBridge({
      consumerAllowedOrigins: ["http://127.0.0.1:5173"],
    });
    const producerToken = server.getProducerToken();
    const consumerToken = server.getConsumerToken();

    // 1. Web Origin allowed for consumer CANNOT open WS with producerToken => 403 FORBIDDEN_ORIGIN
    const webAsProducerStatus = await new Promise<number>((resolve) => {
      const ws = new WebSocket(address.wsUrl, {
        headers: {
          Authorization: `Bearer ${producerToken}`,
          Origin: "http://127.0.0.1:5173",
        },
      });
      ws.on("error", () => undefined);
      ws.once("unexpected-response", (_req, res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
    });
    expect(webAsProducerStatus).toBe(403);

    // 2. Web Origin allowed for consumer CAN open WS with consumerToken as web-app
    const webConsumer = await attemptHandshake({
      wsUrl: address.wsUrl,
      token: consumerToken,
      clientKind: "web-app",
      origin: "http://127.0.0.1:5173",
    });
    expect(webConsumer.response.status).toBe("accepted");

    // 3. Native producer without Origin header authenticated with producerToken succeeds
    const nativeProducer = await attemptHandshake({
      wsUrl: address.wsUrl,
      token: producerToken,
      clientKind: "obsidian-plugin",
    });
    expect(nativeProducer.response.status).toBe("accepted");

    // 4. Producer Origin (app://obsidian.md) is NOT allowed for consumerToken unless explicitly configured
    const obsidianOriginAsConsumerStatus = await new Promise<number>(
      (resolve) => {
        const ws = new WebSocket(address.wsUrl, {
          headers: {
            Authorization: `Bearer ${consumerToken}`,
            Origin: "app://obsidian.md",
          },
        });
        ws.on("error", () => undefined);
        ws.once("unexpected-response", (_req, res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
      },
    );
    expect(obsidianOriginAsConsumerStatus).toBe(403);
  });

  it("enforces read-only HTTP endpoints for both consumer and producer tokens without exposing either secret", async () => {
    const { server, address } = await startTrackedBridge();
    const producerToken = server.getProducerToken();
    const consumerToken = server.getConsumerToken();

    // Seed snapshot with legitimate producer
    const plugin = await connectAndHandshake(
      address.wsUrl,
      producerToken,
      "obsidian-plugin",
    );
    activeSockets.push(plugin.ws);
    const ack = nextWsJsonMessage(plugin.ws);
    plugin.ws.send(JSON.stringify(createSyntheticSnapshot({ sequence: 1 })));
    await ack;

    for (const token of [consumerToken, producerToken]) {
      const headers = { Authorization: `Bearer ${token}` };

      for (const path of ["/health", "/status", "/snapshot", "/diagnostics"]) {
        const res = await sendRawHttpRequest({
          port: address.port,
          path,
          headers,
        });
        expect(res.statusCode, `${path} should return 200`).toBe(200);
        expect(res.text).not.toContain(producerToken);
        expect(res.text).not.toContain(consumerToken);
      }

      // Neither consumer nor producer can write over HTTP
      const writeAttempt = await sendRawHttpRequest({
        port: address.port,
        path: "/snapshot",
        method: "POST",
        headers,
        body: "{}",
      });
      expect(writeAttempt.statusCode).toBe(405);
      expect(writeAttempt.text).not.toContain(producerToken);
      expect(writeAttempt.text).not.toContain(consumerToken);
    }
  });

  it("redacts BOTH producerToken and consumerToken simultaneously in BridgeLogger", () => {
    const producerSecret = "ProducerToken_256BitEntropyExample_0123456789ABCDEF";
    const consumerSecret = "ConsumerToken_256BitEntropyExample_FEDCBA9876543210";
    const sink = new MemoryLogSink();
    const logger = new BridgeLogger(
      [producerSecret, consumerSecret],
      sink,
      () => 1733786000000,
    );

    logger.error(
      "security.dual_redaction",
      `Attempt leaked ${producerSecret} and ${consumerSecret}`,
      {
        payload: [producerSecret, consumerSecret],
        authorization: `Bearer ${producerSecret}`,
      },
    );

    const serialized = JSON.stringify(sink.entries[0]);
    expect(serialized).not.toContain(producerSecret);
    expect(serialized).not.toContain(consumerSecret);
    expect(sink.entries[0]?.message).toBe(
      "Attempt leaked [REDACTED] and [REDACTED]",
    );
    expect(sink.entries[0]?.context).toEqual({
      payload: ["[REDACTED]", "[REDACTED]"],
      authorization: "[REDACTED]",
    });
  });
});
