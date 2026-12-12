import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  LocalBridgeServer,
  ProducerSessionStore,
  createLocalBridgeServer,
  createWindowsNtfsAclProvider,
  evaluateWindowsNtfsAclEntries,
  parseIcaclsOutput,
  type SessionAclProvider,
} from "../src/index.js";
import { MemoryLogSink } from "./test-helpers.js";

const tempDirs: string[] = [];
const activeServers: LocalBridgeServer[] = [];

function createTempSessionPath(): {
  readonly dir: string;
  readonly filePath: string;
} {
  const dir = mkdtempSync(join(tmpdir(), "academic-os-m006-session-"));
  tempDirs.push(dir);
  return {
    dir,
    filePath: join(dir, "academic-os", "producer-session.json"),
  };
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const server = activeServers.pop();
    if (server !== undefined) {
      await server.stop();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Mission 006 — Secure Producer Session Delivery & Windows NTFS ACLs", () => {
  it("publishes producer-session.json atomically with strict Windows NTFS ACLs, never includes consumerToken or logs secrets, and deletes cleanly on shutdown", async () => {
    const { filePath } = createTempSessionPath();
    const logSink = new MemoryLogSink();

    const bridge = createLocalBridgeServer({
      port: 0,
      heartbeatIntervalMs: 0,
      producerSessionFilePath: filePath,
      logSink,
    });
    activeServers.push(bridge);

    const address = await bridge.start();
    const producerToken = bridge.getProducerToken();
    const consumerToken = bridge.getConsumerToken();

    expect(existsSync(filePath)).toBe(true);

    // 1. Read raw file and verify strict payload (contains producerToken, NEVER consumerToken)
    const rawText = readFileSync(filePath, "utf8");
    expect(rawText).toContain(producerToken);
    expect(rawText).not.toContain(consumerToken);

    // 2. Verify real Windows NTFS ACLs via ProducerSessionStore.readAndVerify()
    const store = new ProducerSessionStore({ filePath });
    const verified = store.readAndVerify();
    expect(verified.directoryAcl.ok).toBe(true);
    expect(verified.directoryAcl.unauthorizedPrincipals).toEqual([]);
    expect(verified.directoryAcl.hasInheritedEntries).toBe(false);
    expect(verified.fileAcl.ok).toBe(true);
    expect(verified.fileAcl.unauthorizedPrincipals).toEqual([]);
    expect(verified.fileAcl.hasInheritedEntries).toBe(false);
    expect(verified.record.sessionId).toBe(bridge.getBridgeSessionId());
    expect(verified.record.port).toBe(address.port);
    expect(verified.record.wsUrl).toBe(address.wsUrl);
    expect(verified.record.protocolVersion).toBe("1.0.0");

    // 3. Verify neither token ever leaked into logs
    const serializedLogs = JSON.stringify(logSink.entries);
    expect(serializedLogs).not.toContain(producerToken);
    expect(serializedLogs).not.toContain(consumerToken);

    // 4. Clean shutdown deletes session file belonging to this Bridge instance
    await bridge.stop();
    expect(existsSync(filePath)).toBe(false);
  });

  it("preserves a newer Bridge instance's producer-session.json when an older Bridge shuts down (owner-verified cleanup)", async () => {
    const { filePath } = createTempSessionPath();

    const bridgeOld = createLocalBridgeServer({
      port: 0,
      heartbeatIntervalMs: 0,
      producerSessionFilePath: filePath,
    });
    const bridgeNew = createLocalBridgeServer({
      port: 0,
      heartbeatIntervalMs: 0,
      producerSessionFilePath: filePath,
    });
    activeServers.push(bridgeOld, bridgeNew);

    await bridgeOld.start();
    const addrNew = await bridgeNew.start();

    // Session file now belongs to bridgeNew
    const store = new ProducerSessionStore({ filePath });
    expect(store.readAndVerify().record.sessionId).toBe(
      bridgeNew.getBridgeSessionId(),
    );

    // Stopping bridgeOld MUST NOT delete bridgeNew's credential!
    await bridgeOld.stop();
    expect(existsSync(filePath)).toBe(true);
    const stillValid = store.readAndVerify();
    expect(stillValid.record.sessionId).toBe(bridgeNew.getBridgeSessionId());
    expect(stillValid.record.port).toBe(addrNew.port);
    expect(stillValid.record.producerToken).toBe(bridgeNew.getProducerToken());

    // Stopping bridgeNew removes its own credential cleanly
    await bridgeNew.stop();
    expect(existsSync(filePath)).toBe(false);
  });

  it("rejects real Windows files with overly broad NTFS ACLs (Everyone:R) and fails closed on ACL verification errors", async () => {
    const { filePath } = createTempSessionPath();

    const bridge = createLocalBridgeServer({
      port: 0,
      heartbeatIntervalMs: 0,
      producerSessionFilePath: filePath,
    });
    activeServers.push(bridge);
    await bridge.start();

    // Grant Everyone (S-1-1-0) read access on the real NTFS file to simulate unsafe permissions
    execFileSync("icacls.exe", [filePath, "/grant", "*S-1-1-0:R"], {
      windowsHide: true,
    });

    const store = new ProducerSessionStore({ filePath });
    expect(() => store.readAndVerify()).toThrow(/unsafe NTFS ACLs/i);

    // Restore strict ACL before cleanup
    const provider = createWindowsNtfsAclProvider();
    provider.restrictPath(filePath, "file", provider.getCurrentIdentity());
    await bridge.stop();

    // Simulate ACL failure during Bridge.start() -> Bridge must fail safely and NOT listen or expose file
    const { filePath: failSafePath } = createTempSessionPath();
    const logSink = new MemoryLogSink();
    const failingAclProvider: SessionAclProvider = {
      getCurrentIdentity: () => ({
        accountName: "TEST\\user",
        sid: "S-1-5-21-0-0-0-1001",
      }),
      restrictPath: () => undefined,
      verifyPath: () => ({
        ok: false,
        reason: "Simulated NTFS ACL grants access to Everyone",
        entries: [
          { principal: "Everyone", permissions: "(R)", inherited: false },
        ],
        unauthorizedPrincipals: ["Everyone"],
        hasInheritedEntries: false,
      }),
    };

    const failingBridge = createLocalBridgeServer({
      port: 0,
      heartbeatIntervalMs: 0,
      producerSessionFilePath: failSafePath,
      sessionAclProvider: failingAclProvider,
      logSink,
    });
    activeServers.push(failingBridge);

    await expect(failingBridge.start()).rejects.toThrow(/NTFS ACL/i);
    expect(failingBridge.isRunning()).toBe(false);
    expect(existsSync(failSafePath)).toBe(false);
    expect(JSON.stringify(logSink.entries)).not.toContain(
      failingBridge.getProducerToken(),
    );
  });

  it("rejects malformed/invalid session payloads and evaluates icacls multi-ACE output accurately", () => {
    const sampleMultiAce = [
      "C:\\Users\\iskau\\AppData\\Local\\academic-os\\producer-session.json NT AUTHORITY\\SYSTEM:(I)(F)",
      "                                                                    BUILTIN\\Administrators:(I)(F)",
      "                                                                    KOUTZ\\iskau:(I)(F)",
      "",
      "Successfully processed 1 files; Failed processing 0 files",
    ].join("\r\n");

    const parsedEntries = parseIcaclsOutput(
      "C:\\Users\\iskau\\AppData\\Local\\academic-os\\producer-session.json",
      sampleMultiAce,
    );
    expect(parsedEntries).toHaveLength(3);

    const evalResult = evaluateWindowsNtfsAclEntries(parsedEntries, {
      accountName: "koutz\\iskau",
      sid: "S-1-5-21-1798543629-2934460229-1684655844-1001",
    });
    expect(evalResult.ok).toBe(false);
    expect(evalResult.unauthorizedPrincipals).toContain("NT AUTHORITY\\SYSTEM");
    expect(evalResult.hasInheritedEntries).toBe(true);

    // Invalid payload file is rejected by readAndVerify
    const { filePath } = createTempSessionPath();
    const provider = createWindowsNtfsAclProvider();
    const identity = provider.getCurrentIdentity();
    const dir = join(filePath, "..");
    execFileSync("cmd.exe", ["/c", "mkdir", dir], { windowsHide: true });
    provider.restrictPath(dir, "directory", identity);
    writeFileSync(
      filePath,
      JSON.stringify({ version: 1, host: "0.0.0.0", producerToken: "short" }),
      "utf8",
    );
    provider.restrictPath(filePath, "file", identity);

    const store = new ProducerSessionStore({ filePath });
    expect(() => store.readAndVerify()).toThrow(/validation/i);
  });
});
