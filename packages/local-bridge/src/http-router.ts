import type { IncomingMessage, ServerResponse } from "node:http";
import {
  BridgeStatusSchema,
  PROTOCOL_VERSION,
  VaultIdSchema,
  type ProtocolError,
} from "@academic-os/contracts";
import type { BridgeSecurityGuard } from "./auth.js";
import { createProtocolError } from "./errors.js";
import type { BridgeLogger } from "./logger.js";
import type { VaultStateStore } from "./state-store.js";
import type {
  BridgePrincipalRole,
  BridgeStatusFactory,
  HealthResponsePayload,
} from "./types.js";

/**
 * Explicit read-only HTTP authorization matrix.
 * Both consumer and producer credentials may read bridge status/projection via GET.
 * Neither credential can mutate state over HTTP (all non-GET methods return 405).
 */
export const HTTP_ENDPOINT_ALLOWED_ROLES: Readonly<
  Record<
    "/health" | "/status" | "/snapshot" | "/diagnostics",
    readonly BridgePrincipalRole[]
  >
> = {
  "/health": ["consumer", "producer"],
  "/status": ["consumer", "producer"],
  "/snapshot": ["consumer", "producer"],
  "/diagnostics": ["consumer", "producer"],
};

export interface HttpRouterDependencies {
  readonly securityGuard: BridgeSecurityGuard;
  readonly stateStore: VaultStateStore;
  readonly logger: BridgeLogger;
  readonly getBoundPort: () => number;
  readonly getBridgeStatus: BridgeStatusFactory;
  readonly maxBodyBytes: number;
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders?: Readonly<Record<string, string>>,
): void {
  const serialized = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Length": String(Buffer.byteLength(serialized, "utf8")),
    ...extraHeaders,
  });
  res.end(serialized);
}

function sendProtocolError(
  res: ServerResponse,
  statusCode: number,
  error: ProtocolError,
  extraHeaders?: Readonly<Record<string, string>>,
): void {
  sendJson(res, statusCode, error, extraHeaders);
}

async function consumeAndCheckBodySize(
  req: IncomingMessage,
  maxBodyBytes: number,
): Promise<{ readonly ok: true } | { readonly ok: false }> {
  const contentLengthHeader = req.headers["content-length"];
  if (typeof contentLengthHeader === "string") {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBodyBytes) {
      return { ok: false };
    }
  }

  return new Promise((resolve) => {
    let totalBytes = 0;
    let settled = false;

    const finish = (ok: boolean): void => {
      if (!settled) {
        settled = true;
        resolve({ ok });
      }
    };

    req.on("data", (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > maxBodyBytes) {
        req.pause();
        finish(false);
      }
    });

    req.on("end", () => finish(true));
    req.on("error", () => finish(false));
  });
}

function isRoleAllowedOnHttpPath(
  pathname: "/health" | "/status" | "/snapshot" | "/diagnostics",
  role: BridgePrincipalRole,
): boolean {
  return HTTP_ENDPOINT_ALLOWED_ROLES[pathname].includes(role);
}

export function createBridgeHttpHandler(
  deps: HttpRouterDependencies,
): (req: IncomingMessage, res: ServerResponse) => void {
  return (req: IncomingMessage, res: ServerResponse): void => {
    void handleHttpRequest(req, res, deps).catch(() => {
      if (!res.headersSent) {
        deps.logger.error(
          "http.internal_error",
          "Unhandled exception while serving HTTP request",
        );
        sendProtocolError(
          res,
          500,
          createProtocolError(
            "INTERNAL_ERROR",
            "Unexpected error while processing local bridge request",
          ),
        );
      }
    });
  };
}

async function handleHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  deps: HttpRouterDependencies,
): Promise<void> {
  const boundPort = deps.getBoundPort();
  const security = deps.securityGuard.verifyRequest(req, boundPort);

  if (!security.ok) {
    deps.stateStore.recordRejection(security.error.code, security.error.message);
    deps.logger.warn("http.security_rejected", security.error.message, {
      httpStatus: security.httpStatus,
      method: req.method ?? "UNKNOWN",
      url: req.url ?? "",
    });
    sendProtocolError(res, security.httpStatus, security.error);
    return;
  }

  const bodyCheck = await consumeAndCheckBodySize(req, deps.maxBodyBytes);
  if (!bodyCheck.ok) {
    const error = createProtocolError(
      "INVALID_MESSAGE",
      `Request payload exceeds limit of ${deps.maxBodyBytes} bytes`,
    );
    deps.stateStore.recordRejection(error.code, error.message);
    sendProtocolError(res, 413, error);
    return;
  }

  if (req.method !== "GET") {
    const error = createProtocolError(
      "INVALID_MESSAGE",
      `HTTP method "${req.method ?? "UNKNOWN"}" is not permitted; Local Bridge PoC v0.1 is strictly read-only`,
    );
    deps.stateStore.recordRejection(error.code, error.message);
    sendProtocolError(res, 405, error, { Allow: "GET" });
    return;
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
  } catch {
    const error = createProtocolError(
      "INVALID_MESSAGE",
      "Malformed request URL",
    );
    deps.stateStore.recordRejection(error.code, error.message);
    sendProtocolError(res, 400, error);
    return;
  }

  const pathname = parsedUrl.pathname;

  if (pathname === "/health") {
    if (!isRoleAllowedOnHttpPath("/health", security.role)) {
      sendProtocolError(
        res,
        403,
        createProtocolError(
          "UNAUTHORIZED",
          `Role "${security.role}" is not permitted on /health`,
        ),
      );
      return;
    }

    const bridgeStatus = BridgeStatusSchema.parse(deps.getBridgeStatus());
    const payload: HealthResponsePayload = {
      status: "ok",
      state: bridgeStatus.state,
      protocolVersion: PROTOCOL_VERSION,
      uptimeMs: bridgeStatus.uptimeMs,
      pluginConnected: bridgeStatus.pluginConnected,
    };
    sendJson(res, 200, payload);
    return;
  }

  if (pathname === "/status") {
    if (!isRoleAllowedOnHttpPath("/status", security.role)) {
      sendProtocolError(
        res,
        403,
        createProtocolError(
          "UNAUTHORIZED",
          `Role "${security.role}" is not permitted on /status`,
        ),
      );
      return;
    }

    const rawVaultId = parsedUrl.searchParams.get("vaultId");
    let vaultId: string | undefined;
    if (rawVaultId !== null) {
      const validated = VaultIdSchema.safeParse(rawVaultId);
      if (!validated.success) {
        const error = createProtocolError(
          "INVALID_MESSAGE",
          "Invalid vaultId query parameter",
        );
        deps.stateStore.recordRejection(error.code, error.message);
        sendProtocolError(res, 400, error);
        return;
      }
      vaultId = validated.data;
    }
    const bridgeStatus = BridgeStatusSchema.parse(
      deps.getBridgeStatus(vaultId),
    );
    sendJson(res, 200, bridgeStatus);
    return;
  }

  if (pathname === "/snapshot") {
    if (!isRoleAllowedOnHttpPath("/snapshot", security.role)) {
      sendProtocolError(
        res,
        403,
        createProtocolError(
          "UNAUTHORIZED",
          `Role "${security.role}" is not permitted on /snapshot`,
        ),
      );
      return;
    }

    const rawVaultId = parsedUrl.searchParams.get("vaultId");
    let vaultId: string | undefined;
    if (rawVaultId !== null) {
      const validated = VaultIdSchema.safeParse(rawVaultId);
      if (!validated.success) {
        const error = createProtocolError(
          "INVALID_MESSAGE",
          "Invalid vaultId query parameter",
        );
        deps.stateStore.recordRejection(error.code, error.message);
        sendProtocolError(res, 400, error);
        return;
      }
      vaultId = validated.data;
    }

    const snapshot = deps.stateStore.getSnapshot(vaultId);
    if (snapshot === undefined) {
      sendProtocolError(
        res,
        404,
        createProtocolError(
          "RESOURCE_NOT_FOUND",
          "No validated snapshot is currently available for the requested vault",
          vaultId !== undefined ? { details: { vaultId } } : undefined,
        ),
      );
      return;
    }

    sendJson(res, 200, snapshot);
    return;
  }

  if (pathname === "/diagnostics") {
    if (!isRoleAllowedOnHttpPath("/diagnostics", security.role)) {
      sendProtocolError(
        res,
        403,
        createProtocolError(
          "UNAUTHORIZED",
          `Role "${security.role}" is not permitted on /diagnostics`,
        ),
      );
      return;
    }

    const rawVaultId = parsedUrl.searchParams.get("vaultId");
    let vaultId: string | undefined;
    if (rawVaultId !== null) {
      const validated = VaultIdSchema.safeParse(rawVaultId);
      if (!validated.success) {
        const error = createProtocolError(
          "INVALID_MESSAGE",
          "Invalid vaultId query parameter",
        );
        deps.stateStore.recordRejection(error.code, error.message);
        sendProtocolError(res, 400, error);
        return;
      }
      vaultId = validated.data;
    }

    sendJson(res, 200, deps.stateStore.getDiagnostics(vaultId));
    return;
  }

  sendProtocolError(
    res,
    404,
    createProtocolError(
      "RESOURCE_NOT_FOUND",
      `Endpoint "${pathname}" does not exist`,
    ),
  );
}
