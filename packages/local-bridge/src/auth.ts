import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { ProtocolError } from "@academic-os/contracts";
import { createProtocolError } from "./errors.js";
import {
  DEFAULT_BRIDGE_HOST,
  DEFAULT_CONSUMER_ALLOWED_ORIGINS,
  DEFAULT_PRODUCER_ALLOWED_ORIGINS,
  type BridgePrincipalRole,
} from "./types.js";

const MIN_TOKEN_BYTES = 32; // 256 bits minimum entropy
const MIN_TOKEN_STRING_LENGTH = 43; // base64url(32 bytes) = 43 chars
const TOKEN_CHAR_REGEX = /^[A-Za-z0-9._~+/=-]+$/;
const WEB_ORIGIN_SCHEME_REGEX = /^https?:\/\//i;

export function generateBridgeToken(): string {
  return randomBytes(MIN_TOKEN_BYTES).toString("base64url");
}

export function validateProvidedToken(
  token: string,
  label = "Bridge auth token",
): string {
  const trimmed = token.trim();
  if (
    trimmed.length < MIN_TOKEN_STRING_LENGTH ||
    !TOKEN_CHAR_REGEX.test(trimmed)
  ) {
    throw new Error(
      `${label} must provide at least 256 bits of entropy (>= ${MIN_TOKEN_STRING_LENGTH} URL-safe characters)`,
    );
  }
  return trimmed;
}

export function assertLocalOnlyHost(host: string): typeof DEFAULT_BRIDGE_HOST {
  if (host !== DEFAULT_BRIDGE_HOST) {
    throw new Error(
      `Local Bridge is strictly restricted to "${DEFAULT_BRIDGE_HOST}"; refused host "${host}"`,
    );
  }
  return DEFAULT_BRIDGE_HOST;
}

function sha256Digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

export function timingSafeTokenEquals(
  expectedToken: string,
  candidateToken: string,
): boolean {
  const expectedDigest = sha256Digest(expectedToken);
  const candidateDigest = sha256Digest(candidateToken);
  return timingSafeEqual(expectedDigest, candidateDigest);
}

export function extractBearerToken(
  authorizationHeader: string | string[] | undefined,
): string | undefined {
  if (typeof authorizationHeader !== "string") {
    return undefined;
  }
  const match = /^Bearer\s+(\S+)$/.exec(authorizationHeader.trim());
  return match?.[1];
}

export interface BridgeSecurityGuardConfig {
  readonly producerToken: string;
  readonly consumerToken: string;
  readonly producerAllowedOrigins?: readonly string[];
  readonly consumerAllowedOrigins?: readonly string[];
}

export type RequestSecurityCheck =
  | { readonly ok: true; readonly role: BridgePrincipalRole }
  | {
      readonly ok: false;
      readonly httpStatus: 400 | 401 | 403;
      readonly error: ProtocolError;
    };

function normalizeOriginAllowlist(origins: readonly string[]): Set<string> {
  return new Set(
    origins
      .map((origin) => origin.trim().toLowerCase())
      .filter((origin) => origin.length > 0),
  );
}

export class BridgeSecurityGuard {
  readonly #producerToken: string;
  readonly #consumerToken: string;
  readonly #producerAllowedOrigins: ReadonlySet<string>;
  readonly #consumerAllowedOrigins: ReadonlySet<string>;

  constructor(config: BridgeSecurityGuardConfig) {
    this.#producerToken = validateProvidedToken(
      config.producerToken,
      "Producer auth token",
    );
    this.#consumerToken = validateProvidedToken(
      config.consumerToken,
      "Consumer auth token",
    );

    if (timingSafeTokenEquals(this.#producerToken, this.#consumerToken)) {
      throw new Error(
        "Producer and consumer auth tokens must be cryptographically distinct",
      );
    }

    const producerOrigins = normalizeOriginAllowlist(
      config.producerAllowedOrigins ?? DEFAULT_PRODUCER_ALLOWED_ORIGINS,
    );
    for (const origin of producerOrigins) {
      if (WEB_ORIGIN_SCHEME_REGEX.test(origin)) {
        throw new Error(
          `Web origin "${origin}" is not permitted in producerAllowedOrigins`,
        );
      }
    }

    this.#producerAllowedOrigins = producerOrigins;
    this.#consumerAllowedOrigins = normalizeOriginAllowlist(
      config.consumerAllowedOrigins ?? DEFAULT_CONSUMER_ALLOWED_ORIGINS,
    );
  }

  verifyRequest(
    req: IncomingMessage,
    boundPort: number,
  ): RequestSecurityCheck {
    // 1. Validate Host header against loopback + bound port (prevents DNS rebinding)
    const hostHeader = req.headers.host;
    if (typeof hostHeader !== "string" || hostHeader.trim().length === 0) {
      return {
        ok: false,
        httpStatus: 400,
        error: createProtocolError(
          "INVALID_MESSAGE",
          "Missing or invalid Host header",
        ),
      };
    }

    const normalizedHost = hostHeader.trim().toLowerCase();
    const allowedHosts = new Set([
      `${DEFAULT_BRIDGE_HOST}:${boundPort}`,
      `localhost:${boundPort}`,
      DEFAULT_BRIDGE_HOST,
      "localhost",
    ]);

    if (!allowedHosts.has(normalizedHost)) {
      return {
        ok: false,
        httpStatus: 403,
        error: createProtocolError(
          "FORBIDDEN_ORIGIN",
          "Host header is not permitted for local bridge access",
        ),
      };
    }

    // 2. Authenticate Bearer token in constant time across BOTH credentials to derive server-side role
    const candidate = extractBearerToken(req.headers.authorization);
    if (candidate === undefined) {
      return {
        ok: false,
        httpStatus: 401,
        error: createProtocolError(
          "UNAUTHORIZED",
          "Missing or invalid local bridge authentication token",
        ),
      };
    }

    const isProducer = timingSafeTokenEquals(this.#producerToken, candidate);
    const isConsumer = timingSafeTokenEquals(this.#consumerToken, candidate);

    if (!isProducer && !isConsumer) {
      return {
        ok: false,
        httpStatus: 401,
        error: createProtocolError(
          "UNAUTHORIZED",
          "Missing or invalid local bridge authentication token",
        ),
      };
    }

    const role: BridgePrincipalRole = isProducer ? "producer" : "consumer";

    // 3. Enforce per-role Origin allowlist (Origin is never a substitute for auth, and Web origins can never use producer role)
    const originHeader = req.headers.origin;
    if (originHeader !== undefined) {
      const allowedOrigins =
        role === "producer"
          ? this.#producerAllowedOrigins
          : this.#consumerAllowedOrigins;

      if (
        typeof originHeader !== "string" ||
        !allowedOrigins.has(originHeader.trim().toLowerCase())
      ) {
        return {
          ok: false,
          httpStatus: 403,
          error: createProtocolError(
            "FORBIDDEN_ORIGIN",
            `Request origin is not permitted for authenticated role "${role}"`,
          ),
        };
      }
    }

    return { ok: true, role };
  }
}
