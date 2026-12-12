import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { WebSocket } from "ws";
import {
  BridgeStatusSchema,
  PROTOCOL_VERSION,
  VaultSnapshotSchema,
  type BridgeStatus,
  type IsoDate,
  type VaultPath,
  type VaultSnapshot,
} from "./packages/contracts/src/index.js";
import {
  buildVaultSnapshot,
  mapNextActions,
  type RawVaultFile,
} from "./packages/domain/src/index.js";
import {
  createLocalBridgeServer,
  type LocalBridgeServer,
  type VaultDiagnosticsPayload,
} from "./packages/local-bridge/src/index.js";
import {
  extractVaultStudyMarkers,
  type RawMarkdownSource,
} from "./src/lib/doubts-parser.js";
import type {
  AcademicOverviewResponse,
  VaultSourceMode,
} from "./src/lib/types.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const TEST_VAULT_DIR = resolve(__dirname, "fixtures/test-vault");
const DEFAULT_REFERENCE_DATE: IsoDate =
  (process.env["ACADEMIC_OS_REFERENCE_DATE"] as IsoDate | undefined) ??
  "2026-12-09";
const SERVER_PORT = Number(process.env["PORT"] ?? 3000);

interface ReadOnlyVaultFile extends RawVaultFile {
  readonly path: string;
  readonly rawContent: string;
}

function readDirectoryFilesReadOnly(
  baseDir: string,
  currentDir: string = baseDir,
  acc: ReadOnlyVaultFile[] = [],
): ReadOnlyVaultFile[] {
  if (!existsSync(currentDir)) {
    return acc;
  }

  const entries = readdirSync(currentDir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );

  for (const entry of entries) {
    const fullPath = resolve(currentDir, entry.name);
    if (entry.isDirectory()) {
      readDirectoryFilesReadOnly(baseDir, fullPath, acc);
    } else if (entry.isFile()) {
      const relPath = relative(baseDir, fullPath).replaceAll("\\", "/");
      acc.push({
        path: relPath,
        rawContent: readFileSync(fullPath, "utf8"),
      });
    }
  }

  return acc;
}

function assertLoopbackBridgeUrl(rawUrl: string): URL {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== "http:") {
    throw new Error(
      `Unsupported bridge protocol "${parsed.protocol}"; Local Bridge uses http://127.0.0.1`,
    );
  }
  if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") {
    throw new Error(
      `Security violation: Local Bridge URL must target 127.0.0.1 (received "${parsed.hostname}")`,
    );
  }
  return parsed;
}

function httpGetJson<T>(
  baseUrl: URL,
  pathname: string,
  consumerToken: string,
): Promise<{ readonly statusCode: number; readonly body: T }> {
  return new Promise((resolvePromise, reject) => {
    const port =
      baseUrl.port.length > 0 ? Number(baseUrl.port) : 80;
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path: pathname,
        method: "GET",
        headers: {
          Authorization: `Bearer ${consumerToken}`,
          Accept: "application/json",
        },
        timeout: 5000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          try {
            const parsed = JSON.parse(text) as T;
            resolvePromise({
              statusCode: res.statusCode ?? 500,
              body: parsed,
            });
          } catch (parseErr) {
            reject(parseErr);
          }
        });
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error("Local Bridge HTTP request timed out"));
    });
    req.on("error", reject);
    req.end();
  });
}

function nextWsJson(ws: WebSocket): Promise<Record<string, unknown>> {
  return new Promise((resolvePromise, reject) => {
    const timer = setTimeout(
      () => reject(new Error("Local Bridge WebSocket response timeout")),
      4000,
    );
    ws.once("message", (raw) => {
      clearTimeout(timer);
      try {
        resolvePromise(
          JSON.parse(raw.toString("utf8")) as Record<string, unknown>,
        );
      } catch (err) {
        reject(err);
      }
    });
  });
}

/**
 * Read-Only BFF Adapter connecting the Academic OS web UI to the existing
 * Local Bridge architecture (loopback 127.0.0.1) without ever exposing tokens
 * to the browser or writing to any Vault.
 */
class AcademicBridgeBffAdapter {
  readonly #mode: VaultSourceMode;
  readonly #sourceLabel: string;
  readonly #vaultReadDir: string | undefined;

  #embeddedBridge: LocalBridgeServer | undefined;
  #producerSocket: WebSocket | undefined;
  #bridgeHttpUrl: URL | undefined;
  #consumerToken: string | undefined;
  #sequence = 0;

  constructor() {
    const externalUrl = process.env["ACADEMIC_OS_BRIDGE_URL"]?.trim();
    const externalToken = process.env["ACADEMIC_OS_CONSUMER_TOKEN"]?.trim();
    const externalVaultDir = process.env["ACADEMIC_OS_VAULT_PATH"]?.trim();

    if (externalUrl && externalToken) {
      this.#mode = "external-bridge";
      this.#bridgeHttpUrl = assertLoopbackBridgeUrl(externalUrl);
      this.#consumerToken = externalToken;
      this.#vaultReadDir = externalVaultDir || undefined;
      this.#sourceLabel = "Local Bridge (127.0.0.1)";
    } else {
      this.#mode = "test-vault";
      this.#vaultReadDir = TEST_VAULT_DIR;
      this.#sourceLabel = "Ambiente de teste · fixtures/test-vault";
    }
  }

  async initialize(): Promise<void> {
    if (this.#mode === "external-bridge") {
      return;
    }

    // Boot authentic LocalBridgeServer on 127.0.0.1 (ephemeral port, no OS session file)
    const bridge = createLocalBridgeServer({
      host: "127.0.0.1",
      port: 0,
      heartbeatIntervalMs: 0,
      referenceDate: DEFAULT_REFERENCE_DATE,
      producerSessionFilePath: false,
      logSink: {
        write: () => {
          // Redacted bridge logs kept silent in dev stdout unless debugging
        },
      },
    });

    const address = await bridge.start();
    this.#embeddedBridge = bridge;
    this.#bridgeHttpUrl = new URL(address.httpUrl);
    this.#consumerToken = bridge.getConsumerToken();

    await this.#connectSyntheticProducer(
      address.wsUrl,
      bridge.getProducerToken(),
    );
    await this.publishTestVaultSnapshot();
  }

  async #connectSyntheticProducer(
    wsUrl: string,
    producerToken: string,
  ): Promise<void> {
    const ws = await new Promise<WebSocket>((resolvePromise, reject) => {
      const socket = new WebSocket(wsUrl, {
        headers: {
          Authorization: `Bearer ${producerToken}`,
          Origin: "app://obsidian.md",
        },
      });
      socket.once("open", () => resolvePromise(socket));
      socket.once("error", reject);
    });

    const handshakePromise = nextWsJson(ws);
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

    const handshakeReply = await handshakePromise;
    if (handshakeReply["status"] !== "accepted") {
      ws.close();
      throw new Error(
        `Synthetic producer handshake rejected by Local Bridge: ${String(handshakeReply["status"])}`,
      );
    }

    this.#producerSocket = ws;
  }

  async publishTestVaultSnapshot(): Promise<void> {
    if (
      this.#mode !== "test-vault" ||
      this.#embeddedBridge === undefined ||
      this.#vaultReadDir === undefined
    ) {
      return;
    }

    if (
      this.#producerSocket === undefined ||
      this.#producerSocket.readyState !== WebSocket.OPEN
    ) {
      const address = this.#embeddedBridge.getAddress();
      if (address === undefined) {
        throw new Error("Embedded Local Bridge is not running");
      }
      await this.#connectSyntheticProducer(
        address.wsUrl,
        this.#embeddedBridge.getProducerToken(),
      );
    }

    const ws = this.#producerSocket;
    if (ws === undefined) {
      throw new Error("Synthetic producer socket unavailable");
    }

    this.#sequence += 1;
    const rawFiles = readDirectoryFilesReadOnly(this.#vaultReadDir);
    const built = buildVaultSnapshot(rawFiles, {
      vault: {
        vaultId: "academic-os-test-vault",
        vaultName: "test-vault",
        obsidianVersion: "1.15.1",
        pluginVersion: "0.0.1",
      },
      messageId: randomUUID(),
      snapshotId: randomUUID(),
      timestamp: new Date().toISOString(),
      sequence: this.#sequence,
      referenceDate: DEFAULT_REFERENCE_DATE,
    });

    const ackPromise = nextWsJson(ws);
    ws.send(JSON.stringify(built.snapshot));
    await ackPromise;
  }

  async fetchOverview(): Promise<AcademicOverviewResponse> {
    if (this.#bridgeHttpUrl === undefined || this.#consumerToken === undefined) {
      throw new Error("Local Bridge BFF adapter is not initialized");
    }

    const [statusRes, snapshotRes, diagnosticsRes] = await Promise.all([
      httpGetJson<unknown>(this.#bridgeHttpUrl, "/status", this.#consumerToken),
      httpGetJson<unknown>(
        this.#bridgeHttpUrl,
        "/snapshot",
        this.#consumerToken,
      ),
      httpGetJson<VaultDiagnosticsPayload>(
        this.#bridgeHttpUrl,
        "/diagnostics",
        this.#consumerToken,
      ),
    ]);

    if (statusRes.statusCode !== 200) {
      throw new Error(
        `Local Bridge /status returned HTTP ${statusRes.statusCode}`,
      );
    }
    if (snapshotRes.statusCode !== 200) {
      throw new Error(
        `Local Bridge /snapshot returned HTTP ${snapshotRes.statusCode}`,
      );
    }
    if (diagnosticsRes.statusCode !== 200) {
      throw new Error(
        `Local Bridge /diagnostics returned HTTP ${diagnosticsRes.statusCode}`,
      );
    }

    const bridgeStatus: BridgeStatus = BridgeStatusSchema.parse(statusRes.body);
    const snapshot: VaultSnapshot = VaultSnapshotSchema.parse(snapshotRes.body);
    const diagnostics = diagnosticsRes.body;

    // Derive full historical nextActions deterministically from snapshot studySessions
    const nextActionsResult = mapNextActions(snapshot.studySessions);

    // Extract read-only #dúvida, ERRO:, and FC: markers directly from Markdown notes
    const sessionsByPath = new Map(
      snapshot.studySessions.map((session) => [session.notePath, session]),
    );
    const knownCourseIds = new Set(snapshot.courses.map((course) => course.id));

    let markdownSources: RawMarkdownSource[] = [];
    if (this.#vaultReadDir !== undefined && existsSync(this.#vaultReadDir)) {
      const files = readDirectoryFilesReadOnly(this.#vaultReadDir);
      markdownSources = files
        .filter((file) => file.path.toLowerCase().endsWith(".md"))
        .map((file) => ({
          notePath: file.path.normalize("NFC") as VaultPath,
          rawContent: file.rawContent,
        }));
    }

    const extractedMarkers = extractVaultStudyMarkers(
      markdownSources,
      sessionsByPath,
      knownCourseIds,
    );

    return {
      mode: this.#mode,
      sourceLabel: this.#sourceLabel,
      readOnly: true,
      referenceDate: DEFAULT_REFERENCE_DATE,
      fetchedAt: new Date().toISOString(),
      bridgeStatus,
      snapshot,
      diagnostics: {
        vaultId: diagnostics.vaultId,
        lastSnapshotId: diagnostics.lastSnapshotId,
        lastSequence: diagnostics.lastSequence,
        reconciliationRequired: diagnostics.reconciliationRequired,
        courseWeightSummaries: diagnostics.courseWeightSummaries,
        domainDiagnostics: diagnostics.domainDiagnostics,
        counters: diagnostics.counters,
      },
      allNextActions: nextActionsResult.allActions,
      doubts: extractedMarkers.doubts,
      studyMarkers: extractedMarkers.allMarkers,
    };
  }

  async shutdown(): Promise<void> {
    if (this.#producerSocket !== undefined) {
      try {
        this.#producerSocket.close();
      } catch {
        // ignore close errors during shutdown
      }
      this.#producerSocket = undefined;
    }
    if (this.#embeddedBridge !== undefined) {
      await this.#embeddedBridge.stop();
      this.#embeddedBridge = undefined;
    }
  }
}

async function startServer(): Promise<void> {
  const adapter = new AcademicBridgeBffAdapter();
  await adapter.initialize();

  const app = express();
  app.disable("x-powered-by");

  // Enforce strictly read-only contract on all Academic OS API routes
  app.use("/api/academic", (req, res, next) => {
    if (req.method !== "GET") {
      res.status(405).json({
        code: "METHOD_NOT_ALLOWED",
        message:
          "Academic OS PoC v0.1 opera estritamente em modo de leitura (apenas GET).",
      });
      return;
    }
    res.setHeader("Cache-Control", "no-store");
    next();
  });

  app.get("/api/academic/overview", async (_req, res) => {
    try {
      const overview = await adapter.fetchOverview();
      res.status(200).json(overview);
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : "Não foi possível obter a projeção da Local Bridge.";
      res.status(503).json({
        code: "BRIDGE_UNAVAILABLE",
        message,
      });
    }
  });

  app.get("/api/academic/refresh", async (_req, res) => {
    try {
      await adapter.publishTestVaultSnapshot();
      const overview = await adapter.fetchOverview();
      res.status(200).json(overview);
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : "Falha ao reconciliar a projeção com a Local Bridge.";
      res.status(503).json({
        code: "BRIDGE_UNAVAILABLE",
        message,
      });
    }
  });

  const isProduction = process.env["NODE_ENV"] === "production";
  if (isProduction) {
    const distDir = resolve(__dirname, "dist");
    app.use(express.static(distDir));
    app.get("/{*splat}", (_req, res) => {
      res.sendFile(resolve(distDir, "index.html"));
    });
  } else {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false },
      appType: "spa",
    });
    app.use(vite.middlewares);
  }

  const httpServer = app.listen(SERVER_PORT, "0.0.0.0", () => {
    console.log(
      `[academic-os-web] Interface pronta em http://localhost:${SERVER_PORT} (read-only via Local Bridge 127.0.0.1)`,
    );
  });

  const handleShutdown = async (): Promise<void> => {
    httpServer.close();
    await adapter.shutdown();
    process.exit(0);
  };

  process.once("SIGINT", () => {
    void handleShutdown();
  });
  process.once("SIGTERM", () => {
    void handleShutdown();
  });
}

void startServer().catch((err) => {
  console.error("[academic-os-web] Falha ao iniciar servidor:", err);
  process.exit(1);
});
