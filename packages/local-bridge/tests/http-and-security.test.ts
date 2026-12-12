import { createServer } from "node:net";
import {
  BridgeStatusSchema,
  ProtocolErrorSchema,
} from "@academic-os/contracts";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_BRIDGE_HOST,
  LocalBridgeServer,
  createLocalBridgeServer,
} from "../src/index.js";
import { MemoryLogSink, sendRawHttpRequest } from "./test-helpers.js";

const activeServers: LocalBridgeServer[] = [];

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
  while (activeServers.length > 0) {
    const server = activeServers.pop();
    if (server !== undefined) {
      await server.stop();
    }
  }
});

describe("Local Bridge HTTP and Security", () => {
  it("refuses any non-loopback host and weak auth tokens before listening", () => {
    expect(() => createLocalBridgeServer({ host: "0.0.0.0" })).toThrow(
      /127\.0\.0\.1/,
    );
    expect(() => createLocalBridgeServer({ host: "::" })).toThrow(
      /127\.0\.0\.1/,
    );
    expect(() => createLocalBridgeServer({ host: "192.168.1.50" })).toThrow(
      /127\.0\.0\.1/,
    );
    expect(() =>
      createLocalBridgeServer({ producerToken: "too-short-token" }),
    ).toThrow(/256 bits/);
    expect(() =>
      createLocalBridgeServer({ consumerToken: "too-short-token" }),
    ).toThrow(/256 bits/);
    const shared = "A".repeat(43);
    expect(() =>
      createLocalBridgeServer({
        producerToken: shared,
        consumerToken: shared,
      }),
    ).toThrow(/distinct/i);
  });

  it("binds exclusively to 127.0.0.1 and falls back dynamically when preferred port is occupied", async () => {
    const blocker = createServer();
    await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
    const blockerAddr = blocker.address();
    const occupiedPort =
      typeof blockerAddr === "object" && blockerAddr !== null
        ? blockerAddr.port
        : 0;

    try {
      const { server, address } = await startTrackedBridge({
        port: occupiedPort,
        allowDynamicPortFallback: true,
      });

      expect(address.host).toBe(DEFAULT_BRIDGE_HOST);
      expect(address.port).not.toBe(occupiedPort);
      expect(address.port).toBeGreaterThan(0);
      expect(server.getProducerToken().length).toBeGreaterThanOrEqual(43);
      expect(server.getConsumerToken().length).toBeGreaterThanOrEqual(43);
      expect(server.getProducerToken()).not.toBe(server.getConsumerToken());
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });

  it("serves authenticated /health, /status, /diagnostics, and returns 404 on /snapshot when empty", async () => {
    const { server, address } = await startTrackedBridge();
    const headers = { Authorization: `Bearer ${server.getConsumerToken()}` };

    const health = await sendRawHttpRequest({
      port: address.port,
      path: "/health",
      headers,
    });
    expect(health.statusCode).toBe(200);
    expect(health.json).toMatchObject({
      status: "ok",
      state: "ready",
      protocolVersion: "1.0.0",
      pluginConnected: false,
    });

    const status = await sendRawHttpRequest({
      port: address.port,
      path: "/status",
      headers,
    });
    expect(status.statusCode).toBe(200);
    expect(BridgeStatusSchema.safeParse(status.json).success).toBe(true);

    const emptySnapshot = await sendRawHttpRequest({
      port: address.port,
      path: "/snapshot",
      headers,
    });
    expect(emptySnapshot.statusCode).toBe(404);
    expect(ProtocolErrorSchema.safeParse(emptySnapshot.json).success).toBe(true);
    expect(emptySnapshot.json).toMatchObject({ code: "RESOURCE_NOT_FOUND" });

    const diagnostics = await sendRawHttpRequest({
      port: address.port,
      path: "/diagnostics",
      headers,
    });
    expect(diagnostics.statusCode).toBe(200);
    expect(diagnostics.json).toMatchObject({
      vaultId: null,
      knownVaultIds: [],
      lastSnapshotId: null,
      lastSequence: null,
    });
  });

  it("rejects unauthenticated requests, invalid tokens, forbidden Origins, and spoofed Host headers with normalized ProtocolErrors", async () => {
    const logSink = new MemoryLogSink();
    const { server, address } = await startTrackedBridge({ logSink });
    const producerToken = server.getProducerToken();
    const consumerToken = server.getConsumerToken();

    // Missing token on all endpoints (including /health)
    for (const path of ["/health", "/status", "/snapshot", "/diagnostics"]) {
      const res = await sendRawHttpRequest({ port: address.port, path });
      expect(res.statusCode).toBe(401);
      expect(ProtocolErrorSchema.safeParse(res.json).success).toBe(true);
      expect(res.json).toMatchObject({ code: "UNAUTHORIZED" });
    }

    // Wrong token
    const badTokenRes = await sendRawHttpRequest({
      port: address.port,
      path: "/health",
      headers: { Authorization: `Bearer ${"x".repeat(43)}` },
    });
    expect(badTokenRes.statusCode).toBe(401);
    expect(ProtocolErrorSchema.safeParse(badTokenRes.json).success).toBe(true);

    // Forbidden Origin even with valid token
    const badOriginRes = await sendRawHttpRequest({
      port: address.port,
      path: "/health",
      headers: {
        Authorization: `Bearer ${consumerToken}`,
        Origin: "https://evil.example",
      },
    });
    expect(badOriginRes.statusCode).toBe(403);
    expect(ProtocolErrorSchema.safeParse(badOriginRes.json).success).toBe(true);
    expect(badOriginRes.json).toMatchObject({ code: "FORBIDDEN_ORIGIN" });

    // Allowed Origin succeeds with valid token
    const allowedOriginRes = await sendRawHttpRequest({
      port: address.port,
      path: "/health",
      headers: {
        Authorization: `Bearer ${producerToken}`,
        Origin: "app://obsidian.md",
      },
    });
    expect(allowedOriginRes.statusCode).toBe(200);

    // DNS rebinding attempt via spoofed Host header
    const badHostRes = await sendRawHttpRequest({
      port: address.port,
      path: "/health",
      headers: {
        Host: `evil.example:${address.port}`,
        Authorization: `Bearer ${consumerToken}`,
      },
    });
    expect(badHostRes.statusCode).toBe(403);
    expect(badHostRes.json).toMatchObject({ code: "FORBIDDEN_ORIGIN" });

    // Verify neither token EVER appeared in any log entry or error response
    const serializedLogs = JSON.stringify(logSink.entries);
    expect(serializedLogs).not.toContain(producerToken);
    expect(serializedLogs).not.toContain(consumerToken);
    expect(badOriginRes.text).not.toContain(producerToken);
    expect(badOriginRes.text).not.toContain(consumerToken);
    expect(badTokenRes.text).not.toContain(producerToken);
    expect(badTokenRes.text).not.toContain(consumerToken);
  });

  it("rejects non-GET methods, unknown paths, invalid query parameters, and oversized payloads cleanly", async () => {
    const { server, address } = await startTrackedBridge({
      maxHttpBodyBytes: 64,
    });
    const headers = { Authorization: `Bearer ${server.getConsumerToken()}` };

    const postRes = await sendRawHttpRequest({
      port: address.port,
      path: "/snapshot",
      method: "POST",
      headers,
      body: "{}",
    });
    expect(postRes.statusCode).toBe(405);
    expect(ProtocolErrorSchema.safeParse(postRes.json).success).toBe(true);

    const oversizedRes = await sendRawHttpRequest({
      port: address.port,
      path: "/health",
      method: "POST",
      headers,
      body: "a".repeat(256),
    });
    expect(oversizedRes.statusCode).toBe(413);
    expect(ProtocolErrorSchema.safeParse(oversizedRes.json).success).toBe(true);

    const invalidQueryRes = await sendRawHttpRequest({
      port: address.port,
      path: "/snapshot?vaultId=%20%20%20",
      headers,
    });
    expect(invalidQueryRes.statusCode).toBe(400);
    expect(ProtocolErrorSchema.safeParse(invalidQueryRes.json).success).toBe(true);

    const unknownPathRes = await sendRawHttpRequest({
      port: address.port,
      path: "/does-not-exist",
      headers,
    });
    expect(unknownPathRes.statusCode).toBe(404);
    expect(ProtocolErrorSchema.safeParse(unknownPathRes.json).success).toBe(true);
  });

  it("shuts down cleanly and idempotently, releasing the port", async () => {
    const { server, address } = await startTrackedBridge();
    expect(server.isRunning()).toBe(true);

    await server.stop();
    expect(server.isRunning()).toBe(false);
    expect(server.getAddress()).toBeUndefined();

    // Idempotent second stop
    await expect(server.stop()).resolves.toBeUndefined();

    // Request after stop fails at TCP layer
    await expect(
      sendRawHttpRequest({
        port: address.port,
        path: "/health",
        headers: { Authorization: `Bearer ${server.getConsumerToken()}` },
      }),
    ).rejects.toThrow();
  });
});
