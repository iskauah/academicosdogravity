import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  PROTOCOL_VERSION,
  type HandshakeRequest,
  type VaultSnapshot,
} from "@academic-os/contracts";
import { buildVaultSnapshot, type RawVaultFile } from "@academic-os/domain";
import { WebSocket } from "ws";
import type { BridgeLogEntry, BridgeLogSink } from "../src/index.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const SYNTHETIC_TEST_VAULT_DIR = resolve(
  __dirname,
  "../../../fixtures/test-vault",
);

export function loadSyntheticVaultFiles(): RawVaultFile[] {
  const results: RawVaultFile[] = [];

  function walk(dir: string): void {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      const fullPath = resolve(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile()) {
        results.push({
          path: relative(SYNTHETIC_TEST_VAULT_DIR, fullPath).replaceAll(
            "\\",
            "/",
          ),
          rawContent: readFileSync(fullPath, "utf8"),
        });
      }
    }
  }

  walk(SYNTHETIC_TEST_VAULT_DIR);
  return results;
}

export function createSyntheticSnapshot(options?: {
  readonly vaultId?: string;
  readonly vaultName?: string;
  readonly sequence?: number;
  readonly snapshotId?: string;
  readonly messageId?: string;
  readonly timestamp?: string;
}): VaultSnapshot {
  const files = loadSyntheticVaultFiles();
  const built = buildVaultSnapshot(files, {
    vault: {
      vaultId: options?.vaultId ?? "synthetic-vault-01",
      vaultName: options?.vaultName ?? "test-vault",
      obsidianVersion: "1.15.1",
      pluginVersion: "0.0.1",
    },
    messageId: options?.messageId ?? randomUUID(),
    snapshotId: options?.snapshotId ?? randomUUID(),
    timestamp: options?.timestamp ?? "2026-12-09T23:00:00.000Z",
    sequence: options?.sequence ?? 1,
    referenceDate: "2026-12-09",
  });
  return built.snapshot;
}

export function createHandshakeRequest(options?: {
  readonly clientKind?: HandshakeRequest["clientKind"];
  readonly protocolVersion?: string;
  readonly capabilities?: HandshakeRequest["capabilities"];
}): Record<string, unknown> {
  return {
    type: "handshake.request",
    protocolVersion: options?.protocolVersion ?? PROTOCOL_VERSION,
    messageId: randomUUID(),
    timestamp: "2026-12-09T23:00:00.000Z",
    clientKind: options?.clientKind ?? "obsidian-plugin",
    clientVersion: "0.0.1",
    capabilities: options?.capabilities ?? [
      "vault.snapshot.read",
      "vault.events.stream",
      "bridge.status.read",
    ],
  };
}

export class MemoryLogSink implements BridgeLogSink {
  readonly entries: BridgeLogEntry[] = [];

  write(entry: BridgeLogEntry): void {
    this.entries.push(entry);
  }
}

export interface RawHttpResponse {
  readonly statusCode: number;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly text: string;
  readonly json: unknown;
}

export function sendRawHttpRequest(options: {
  readonly port: number;
  readonly path: string;
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
}): Promise<RawHttpResponse> {
  return new Promise((resolvePromise, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: options.port,
        path: options.path,
        method: options.method ?? "GET",
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json: unknown;
          try {
            json = JSON.parse(text);
          } catch {
            json = undefined;
          }
          resolvePromise({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            text,
            json,
          });
        });
      },
    );

    req.on("error", reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

export function openAuthenticatedWs(
  wsUrl: string,
  token: string,
  extraHeaders?: Readonly<Record<string, string>>,
): Promise<WebSocket> {
  return new Promise((resolvePromise, reject) => {
    const ws = new WebSocket(wsUrl, {
      headers: {
        Authorization: `Bearer ${token}`,
        ...extraHeaders,
      },
    });
    ws.once("open", () => resolvePromise(ws));
    ws.once("error", reject);
  });
}

export function nextWsJsonMessage(
  ws: WebSocket,
  timeoutMs = 3000,
): Promise<unknown> {
  return new Promise((resolvePromise, reject) => {
    const timer = setTimeout(() => {
      ws.off("message", onMessage);
      reject(new Error(`Timed out waiting for WebSocket message after ${timeoutMs}ms`));
    }, timeoutMs);

    const onMessage = (raw: Buffer | ArrayBuffer | Buffer[]): void => {
      clearTimeout(timer);
      const text = Array.isArray(raw)
        ? Buffer.concat(raw).toString("utf8")
        : Buffer.isBuffer(raw)
          ? raw.toString("utf8")
          : Buffer.from(raw).toString("utf8");
      try {
        resolvePromise(JSON.parse(text));
      } catch (err) {
        reject(err);
      }
    };

    ws.once("message", onMessage);
  });
}

export async function connectAndHandshake(
  wsUrl: string,
  token: string,
  clientKind: HandshakeRequest["clientKind"] = "obsidian-plugin",
  origin?: string,
): Promise<{ readonly ws: WebSocket; readonly response: unknown }> {
  const effectiveOrigin =
    origin !== undefined
      ? origin
      : clientKind === "obsidian-plugin"
        ? "app://obsidian.md"
        : undefined;
  const ws = await openAuthenticatedWs(
    wsUrl,
    token,
    effectiveOrigin !== undefined ? { Origin: effectiveOrigin } : undefined,
  );
  const replyPromise = nextWsJsonMessage(ws);
  ws.send(JSON.stringify(createHandshakeRequest({ clientKind })));
  const response = await replyPromise;
  return { ws, response };
}

export function closeWsCleanly(ws: WebSocket): Promise<void> {
  return new Promise((resolvePromise) => {
    if (ws.readyState === WebSocket.CLOSED) {
      resolvePromise();
      return;
    }
    ws.once("close", () => resolvePromise());
    ws.close();
  });
}
