import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ProducerSessionStore,
  createLocalBridgeServer,
  type LocalBridgeServer,
} from "@academic-os/local-bridge";
import { afterEach, describe, expect, it } from "vitest";
import {
  AcademicOsSyncController,
  PluginLogger,
  ReadOnlyVaultReader,
  evaluateVaultSafety,
  readProducerSessionCredential,
  sanitizeObsidianFrontmatter,
  type CachedNoteMetadata,
  type PluginLogEntry,
  type ReadOnlyObsidianVaultPort,
  type VaultFileEntry,
} from "../src/index.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const EDGE_CASES_DIR = resolve(__dirname, "../../../fixtures/edge-cases");

const tempDirs: string[] = [];
const activeServers: LocalBridgeServer[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function loadMarkdownDir(baseDir: string): Array<{
  readonly entry: VaultFileEntry;
  readonly content: string;
}> {
  const files: Array<{ readonly entry: VaultFileEntry; readonly content: string }> =
    [];
  function walk(dir: string): void {
    for (const item of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      const full = join(dir, item.name);
      if (item.isDirectory()) {
        walk(full);
      } else if (item.isFile() && item.name.toLowerCase().endsWith(".md")) {
        const relPath = relative(baseDir, full).replaceAll("\\", "/");
        files.push({
          entry: {
            path: relPath,
            basename: item.name.slice(0, -3),
            extension: "md",
            mtimeMs: 1765320000000,
          },
          content: readFileSync(full, "utf8"),
        });
      }
    }
  }
  walk(baseDir);
  return files;
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop();
    if (srv !== undefined) {
      await srv.stop();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Mission 006 — Production Vault Safety Guard (Test #15)", () => {
  it("blocks production Vault paths, production Vault name, ambiguous paths, and credentials stored inside the Vault", async () => {
    // 1. Direct production Vault path (NEVER opened or touched on disk — evaluated lexically)
    const prodPath = evaluateVaultSafety({
      vaultName: "faculdade",
      vaultBasePath: "C:\\Users\\iskau\\Documents\\Insights\\faculdade",
    });
    expect(prodPath.allowed).toBe(false);
    if (!prodPath.allowed) {
      expect(prodPath.code).toBe("PRODUCTION_VAULT_BLOCKED");
    }

    // 2. Nested path inside production Vault with a disguised vault name
    const nestedProd = evaluateVaultSafety({
      vaultName: "teste-disfarçado",
      vaultBasePath:
        "C:\\Users\\iskau\\Documents\\Insights\\faculdade\\contabilidade",
    });
    expect(nestedProd.allowed).toBe(false);
    if (!nestedProd.allowed) {
      expect(nestedProd.code).toBe("PRODUCTION_VAULT_BLOCKED");
    }

    // 3. Ambiguous / missing basePath or vaultName
    const missingBase = evaluateVaultSafety({
      vaultName: "test-vault",
      vaultBasePath: null,
    });
    expect(missingBase.allowed).toBe(false);
    if (!missingBase.allowed) {
      expect(missingBase.code).toBe("AMBIGUOUS_VAULT_IDENTITY");
    }

    // 4. Session credential placed inside the test Vault directory is blocked
    const tempVault = createTempDir("academic-os-safe-vault-");
    const insideVaultCred = evaluateVaultSafety({
      vaultName: "academic-os-test-vault",
      vaultBasePath: tempVault,
      sessionFilePath: join(tempVault, ".obsidian", "producer-session.json"),
    });
    expect(insideVaultCred.allowed).toBe(false);
    if (!insideVaultCred.allowed) {
      expect(insideVaultCred.code).toBe("CREDENTIAL_INSIDE_VAULT_BLOCKED");
    }

    // 5. Controller refuses to read notes or connect when attached to production Vault
    let readCalled = false;
    const blockedPort: ReadOnlyObsidianVaultPort = {
      getVaultName: () => "faculdade",
      getVaultBasePath: () => "C:\\Users\\iskau\\Documents\\Insights\\faculdade",
      getMarkdownFiles: () => {
        readCalled = true;
        return [];
      },
      cachedRead: async () => {
        readCalled = true;
        return "";
      },
      getFileCache: () => null,
      getObsidianVersion: () => "1.15.1",
    };

    const controller = new AcademicOsSyncController({
      vaultPort: blockedPort,
      pluginVersion: "0.0.1",
    });
    const result = await controller.start();
    expect(result.allowed).toBe(false);
    expect(readCalled).toBe(false);
    expect(controller.getRuntimeStatus().bridgeMetrics).toBeNull();
  });
});

describe("Mission 006 — Plugin Session Credential Reader & Logger Redaction (Tests #1, #2, #3, #4)", () => {
  it("reads and validates a genuine NTFS-protected producer-session.json and rejects invalid payloads or broad NTFS ACLs", async () => {
    const dir = createTempDir("academic-os-cred-read-");
    const sessionFilePath = join(dir, "academic-os", "producer-session.json");

    const bridge = createLocalBridgeServer({
      port: 0,
      heartbeatIntervalMs: 0,
      producerSessionFilePath: sessionFilePath,
    });
    activeServers.push(bridge);
    const address = await bridge.start();

    // 1. Valid credential passes NTFS ACL + schema verification
    const okRead = readProducerSessionCredential({ filePath: sessionFilePath });
    expect(okRead.ok).toBe(true);
    if (okRead.ok) {
      expect(okRead.credential.port).toBe(address.port);
      expect(okRead.credential.wsUrl).toBe(address.wsUrl);
      expect(okRead.credential.producerToken).toBe(bridge.getProducerToken());
      expect(okRead.directoryAcl.ok).toBe(true);
      expect(okRead.fileAcl.ok).toBe(true);
    }

    // 2. Broad NTFS ACL (Everyone:R) is explicitly rejected by plugin reader
    execFileSync("icacls.exe", [sessionFilePath, "/grant", "*S-1-1-0:R"], {
      windowsHide: true,
    });
    const broadAclRead = readProducerSessionCredential({
      filePath: sessionFilePath,
    });
    expect(broadAclRead.ok).toBe(false);
    if (!broadAclRead.ok) {
      expect(broadAclRead.code).toBe("SESSION_ACL_INVALID");
    }

    // Restore strict ACL before stopping bridge
    const store = new ProducerSessionStore({ filePath: sessionFilePath });
    await bridge.stop();
    expect(
      readProducerSessionCredential({ filePath: sessionFilePath }).ok,
    ).toBe(false);

    // 3. Invalid payload (non-loopback host, incompatible protocol, weak token, malformed JSON)
    const badDir = join(createTempDir("academic-os-bad-cred-"), "academic-os");
    mkdirSync(badDir, { recursive: true });
    const badFile = join(badDir, "producer-session.json");
    const sid = execFileSync("whoami.exe", ["/user", "/fo", "csv", "/nh"], {
      encoding: "utf8",
      windowsHide: true,
    })
      .trim()
      .split('","')[1]
      ?.replace('"', "") ?? "";

    execFileSync(
      "icacls.exe",
      [badDir, "/inheritance:r", "/grant:r", `*${sid}:(OI)(CI)F`],
      { windowsHide: true },
    );

    const invalidPayloads = [
      "{not-json",
      JSON.stringify({
        version: 1,
        sessionId: "11111111-1111-4111-8111-111111111111",
        pid: 1234,
        host: "0.0.0.0",
        port: 47821,
        wsUrl: "ws://127.0.0.1:47821/ws",
        httpUrl: "http://127.0.0.1:47821",
        protocolVersion: "1.0.0",
        producerToken: "A".repeat(43),
        createdAt: "2026-12-09T23:30:00.000Z",
      }),
      JSON.stringify({
        version: 1,
        sessionId: "11111111-1111-4111-8111-111111111111",
        pid: 1234,
        host: "127.0.0.1",
        port: 47821,
        wsUrl: "ws://127.0.0.1:47821/ws",
        httpUrl: "http://127.0.0.1:47821",
        protocolVersion: "2.0.0",
        producerToken: "A".repeat(43),
        createdAt: "2026-12-09T23:30:00.000Z",
      }),
      JSON.stringify({
        version: 1,
        sessionId: "11111111-1111-4111-8111-111111111111",
        pid: 1234,
        host: "127.0.0.1",
        port: 47821,
        wsUrl: "ws://127.0.0.1:47821/ws",
        httpUrl: "http://127.0.0.1:47821",
        protocolVersion: "1.0.0",
        producerToken: "short-token",
        createdAt: "2026-12-09T23:30:00.000Z",
      }),
    ];

    for (const payload of invalidPayloads) {
      writeFileSync(badFile, payload, "utf8");
      execFileSync(
        "icacls.exe",
        [badFile, "/inheritance:r", "/grant:r", `*${sid}:F`],
        { windowsHide: true },
      );
      const res = readProducerSessionCredential({ filePath: badFile });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.code).toBe("SESSION_PAYLOAD_INVALID");
      }
    }

    // Confirm store reference kept healthy
    expect(store.getFilePath()).toBe(sessionFilePath);
  });

  it("redacts producerToken and sensitive keys across all PluginLogger entries", () => {
    const entries: PluginLogEntry[] = [];
    const secret = "ProducerSecretToken_256BitEntropy_ABCDEFGHIJKLMNOPQRST";
    const logger = new PluginLogger({
      sink: { write: (e) => entries.push(e) },
      now: () => 1765320000000,
    });
    logger.registerSecret(secret);

    logger.error("auth.test", `Bearer ${secret} rejected`, {
      producerToken: secret,
      nested: { raw: `leaked-${secret}`, authorization: `Bearer ${secret}` },
      list: [secret, "ok"],
    });

    const serialized = JSON.stringify(entries);
    expect(serialized).not.toContain(secret);
    expect(entries[0]?.message).toBe("Bearer [REDACTED] rejected");
    expect(entries[0]?.context).toEqual({
      producerToken: "[REDACTED]",
      nested: { raw: "leaked-[REDACTED]", authorization: "[REDACTED]" },
      list: ["[REDACTED]", "ok"],
    });
  });
});

describe("Mission 006 — Invalid & Malformed Metadata Resilience (Test #12)", () => {
  it("handles malformed YAML, incomplete assessments, unknown courses, and nested frontmatter objects without crashing", async () => {
    const logger = new PluginLogger();
    const edgeFiles = loadMarkdownDir(EDGE_CASES_DIR);
    const contentByPath = new Map(
      edgeFiles.map((f) => [f.entry.path, f.content]),
    );

    // Simulate Obsidian MetadataCache: returns null for malformed YAML and nested object for one note
    const cacheByPath = new Map<string, CachedNoteMetadata | null>();
    for (const f of edgeFiles) {
      if (f.entry.path.includes("yaml malformado")) {
        cacheByPath.set(f.entry.path, null);
      } else if (f.entry.path.includes("dados incompletos")) {
        cacheByPath.set(f.entry.path, {
          frontmatter: {
            position: { start: { line: 0 }, end: { line: 4 } },
            cadeira: "contabilidade e sociedade",
            nestedUnsupported: { a: 1 },
            peso: "30%",
          },
        });
      } else {
        cacheByPath.set(f.entry.path, null);
      }
    }

    const sanitized = sanitizeObsidianFrontmatter(
      {
        position: { start: { line: 0 } },
        cadeira: "gestão",
        data_avaliacao: new Date("2027-01-15T00:00:00.000Z"),
        nestedObj: { unsupported: true },
        tags: ["estudo", { badItem: true }],
      },
      "gestão/teste.md",
      logger,
    );
    expect(sanitized).toEqual({
      cadeira: "gestão",
      data_avaliacao: "2027-01-15",
      tags: ["estudo"],
    });
    expect(
      logger.getEntries().some((e) => e.event === "vault.frontmatter_value_skipped"),
    ).toBe(true);

    const reader = new ReadOnlyVaultReader({
      vaultPort: {
        getVaultName: () => "edge-cases-vault",
        getVaultBasePath: () => EDGE_CASES_DIR,
        getMarkdownFiles: () => edgeFiles.map((f) => f.entry),
        cachedRead: async (file) => contentByPath.get(file.path) ?? "",
        getFileCache: (file) => cacheByPath.get(file.path) ?? null,
        getObsidianVersion: () => "1.15.1",
      },
      vaultId: "edge-cases-vault-01",
      pluginVersion: "0.0.1",
      referenceDate: "2026-12-09",
      logger,
    });

    const built = await reader.buildSnapshot(1);
    expect(built.snapshot.type).toBe("vault.snapshot");
    const diagCodes = new Set(built.diagnostics.map((d) => d.code));
    expect(diagCodes.has("MALFORMED_FRONTMATTER")).toBe(true);
    expect(diagCodes.has("INVALID_WEIGHT")).toBe(true);
    expect(diagCodes.has("INCOMPLETE_ASSESSMENT")).toBe(true);
    expect(diagCodes.has("UNKNOWN_COURSE_FOLDER")).toBe(true);
    expect(diagCodes.has("COURSE_WEIGHT_SUM_OVER_100")).toBe(true);
  });
});
