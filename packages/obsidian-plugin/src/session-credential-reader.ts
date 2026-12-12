import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  MessageIdSchema,
  PROTOCOL_VERSION,
  TimestampSchema,
  type MessageId,
  type Timestamp,
} from "@academic-os/contracts";

export const PRODUCER_SESSION_SCHEMA_VERSION = 1 as const;
const DEFAULT_BRIDGE_HOST = "127.0.0.1" as const;
const MIN_TOKEN_STRING_LENGTH = 43;
const TOKEN_CHAR_REGEX = /^[A-Za-z0-9._~+/=-]+$/;
const INHERITED_FLAG_REGEX = /\(I\)/i;
const DENY_FLAG_REGEX = /\(N\)|\(DENY\)/i;

export interface ProducerSessionCredential {
  readonly version: typeof PRODUCER_SESSION_SCHEMA_VERSION;
  readonly sessionId: MessageId;
  readonly pid: number;
  readonly host: typeof DEFAULT_BRIDGE_HOST;
  readonly port: number;
  readonly wsUrl: string;
  readonly httpUrl: string;
  readonly protocolVersion: typeof PROTOCOL_VERSION;
  readonly producerToken: string;
  readonly createdAt: Timestamp;
}

export interface WindowsIdentity {
  readonly accountName: string;
  readonly sid: string;
}

export interface SessionAclEntry {
  readonly principal: string;
  readonly permissions: string;
  readonly inherited: boolean;
}

export interface SessionAclCheck {
  readonly ok: boolean;
  readonly reason?: string;
  readonly entries: readonly SessionAclEntry[];
  readonly unauthorizedPrincipals: readonly string[];
  readonly hasInheritedEntries: boolean;
}

export interface CredentialAclVerifier {
  readonly getCurrentIdentity: () => WindowsIdentity;
  readonly verifyPath: (
    targetPath: string,
    identity: WindowsIdentity,
  ) => SessionAclCheck;
}

export type SessionCredentialReadResult =
  | {
      readonly ok: true;
      readonly filePath: string;
      readonly credential: ProducerSessionCredential;
      readonly directoryAcl: SessionAclCheck;
      readonly fileAcl: SessionAclCheck;
    }
  | {
      readonly ok: false;
      readonly code:
        | "SESSION_FILE_NOT_FOUND"
        | "SESSION_PATH_UNSAFE"
        | "SESSION_ACL_INVALID"
        | "SESSION_PAYLOAD_INVALID";
      readonly reason: string;
      readonly filePath: string;
    };

const ALLOWED_KEYS = new Set<string>([
  "version",
  "sessionId",
  "pid",
  "host",
  "port",
  "wsUrl",
  "httpUrl",
  "protocolVersion",
  "producerToken",
  "createdAt",
]);

export function resolveProducerSessionFilePath(
  overridePath?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const fromArg = overridePath?.trim();
  if (fromArg !== undefined && fromArg.length > 0) {
    return resolve(fromArg);
  }

  const fromEnv = env["ACADEMIC_OS_PRODUCER_SESSION_FILE"]?.trim();
  if (fromEnv !== undefined && fromEnv.length > 0) {
    return resolve(fromEnv);
  }

  const localAppData = env["LOCALAPPDATA"]?.trim();
  if (localAppData === undefined || localAppData.length === 0) {
    throw new Error(
      "LOCALAPPDATA is unavailable; cannot resolve secure producer-session.json path",
    );
  }
  return resolve(join(localAppData, "academic-os", "producer-session.json"));
}

function getCurrentWindowsIdentity(): WindowsIdentity {
  const output = execFileSync("whoami.exe", ["/user", "/fo", "csv", "/nh"], {
    encoding: "utf8",
    windowsHide: true,
  }).trim();

  const match = /^"([^"]+)","([^"]+)"$/.exec(output);
  if (match?.[1] === undefined || match[2] === undefined) {
    throw new Error("Unable to resolve current Windows identity via whoami.exe");
  }

  return {
    accountName: match[1].trim(),
    sid: match[2].trim(),
  };
}

function parseIcaclsEntries(
  targetPath: string,
  rawOutput: string,
): readonly SessionAclEntry[] {
  const normalizedTarget = targetPath.toLowerCase();
  const lines = rawOutput.split(/\r?\n/);
  const entries: SessionAclEntry[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i] ?? "";
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) {
      if (entries.length > 0) {
        break;
      }
      continue;
    }

    let aceText: string | undefined;
    if (i === 0) {
      if (rawLine.toLowerCase().startsWith(normalizedTarget)) {
        aceText = rawLine.slice(targetPath.length).trim();
      } else {
        const colonIdx = rawLine.lastIndexOf(":");
        if (colonIdx > 2) {
          const splitSpace = rawLine.lastIndexOf(" ", colonIdx);
          if (splitSpace > 0) {
            aceText = rawLine.slice(splitSpace + 1).trim();
          }
        }
      }
    } else if (/^\s+/.test(rawLine)) {
      aceText = trimmed;
    } else {
      break;
    }

    if (aceText === undefined || aceText.length === 0) {
      continue;
    }

    const sep = aceText.indexOf(":");
    if (sep <= 0) {
      continue;
    }

    const principal = aceText.slice(0, sep).trim();
    const permissions = aceText.slice(sep + 1).trim();
    if (principal.length === 0 || permissions.length === 0) {
      continue;
    }

    entries.push({
      principal,
      permissions,
      inherited: INHERITED_FLAG_REGEX.test(permissions),
    });
  }

  return entries;
}

export function createWindowsCredentialAclVerifier(): CredentialAclVerifier {
  return {
    getCurrentIdentity: getCurrentWindowsIdentity,
    verifyPath(targetPath: string, identity: WindowsIdentity): SessionAclCheck {
      if (process.platform !== "win32") {
        return {
          ok: false,
          reason: `Unsupported platform "${process.platform}" for Windows NTFS ACL verification`,
          entries: [],
          unauthorizedPrincipals: [],
          hasInheritedEntries: false,
        };
      }

      const rawOutput = execFileSync("icacls.exe", [targetPath], {
        encoding: "utf8",
        windowsHide: true,
      });
      const entries = parseIcaclsEntries(targetPath, rawOutput);
      if (entries.length === 0) {
        return {
          ok: false,
          reason: "No NTFS ACE entries parsed from icacls.exe",
          entries,
          unauthorizedPrincipals: [],
          hasInheritedEntries: false,
        };
      }

      const accountLower = identity.accountName.trim().toLowerCase();
      const sidLower = identity.sid.trim().toLowerCase();
      const unauthorizedPrincipals: string[] = [];
      let hasOwner = false;
      let hasInheritedEntries = false;
      let hasDeny = false;

      for (const entry of entries) {
        if (entry.inherited) {
          hasInheritedEntries = true;
        }
        if (DENY_FLAG_REGEX.test(entry.permissions)) {
          hasDeny = true;
        }
        const principalLower = entry.principal.trim().toLowerCase();
        if (
          principalLower === accountLower ||
          principalLower === sidLower ||
          principalLower === `*${sidLower}`
        ) {
          hasOwner = true;
        } else {
          unauthorizedPrincipals.push(entry.principal);
        }
      }

      if (unauthorizedPrincipals.length > 0) {
        return {
          ok: false,
          reason: `Unsafe NTFS ACL grants access to: ${unauthorizedPrincipals.join(", ")}`,
          entries,
          unauthorizedPrincipals,
          hasInheritedEntries,
        };
      }
      if (hasInheritedEntries) {
        return {
          ok: false,
          reason: "Unsafe NTFS ACL contains inherited entries",
          entries,
          unauthorizedPrincipals,
          hasInheritedEntries,
        };
      }
      if (hasDeny || !hasOwner) {
        return {
          ok: false,
          reason: "NTFS ACL does not exclusively grant access to the authorized Windows user",
          entries,
          unauthorizedPrincipals,
          hasInheritedEntries,
        };
      }

      return {
        ok: true,
        entries,
        unauthorizedPrincipals: [],
        hasInheritedEntries: false,
      };
    },
  };
}

function validateCredentialPayload(
  raw: unknown,
):
  | { readonly ok: true; readonly credential: ProducerSessionCredential }
  | { readonly ok: false; readonly reason: string } {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, reason: "Session credential must be a JSON object" };
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_KEYS.has(key)) {
      return { ok: false, reason: `Unexpected field "${key}" in session credential` };
    }
  }
  if (obj["version"] !== PRODUCER_SESSION_SCHEMA_VERSION) {
    return { ok: false, reason: "Unsupported producer session schema version" };
  }
  const sessionId = MessageIdSchema.safeParse(obj["sessionId"]);
  if (!sessionId.success) {
    return { ok: false, reason: "Invalid sessionId UUID" };
  }
  const pid = obj["pid"];
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
    return { ok: false, reason: "Invalid bridge pid" };
  }
  if (obj["host"] !== DEFAULT_BRIDGE_HOST) {
    return { ok: false, reason: `Bridge host must be strictly "${DEFAULT_BRIDGE_HOST}"` };
  }
  const port = obj["port"];
  if (
    typeof port !== "number" ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  ) {
    return { ok: false, reason: "Invalid bridge port" };
  }
  const expectedWsUrl = `ws://${DEFAULT_BRIDGE_HOST}:${port}/ws`;
  const expectedHttpUrl = `http://${DEFAULT_BRIDGE_HOST}:${port}`;
  if (obj["wsUrl"] !== expectedWsUrl || obj["httpUrl"] !== expectedHttpUrl) {
    return { ok: false, reason: "Bridge URLs do not match 127.0.0.1 and bound port" };
  }
  if (obj["protocolVersion"] !== PROTOCOL_VERSION) {
    return {
      ok: false,
      reason: `Unsupported bridge protocolVersion "${String(obj["protocolVersion"])}"`,
    };
  }
  const rawToken = obj["producerToken"];
  if (typeof rawToken !== "string") {
    return { ok: false, reason: "Missing producerToken" };
  }
  const producerToken = rawToken.trim();
  if (
    producerToken.length < MIN_TOKEN_STRING_LENGTH ||
    !TOKEN_CHAR_REGEX.test(producerToken)
  ) {
    return {
      ok: false,
      reason: "producerToken fails minimum 256-bit entropy format validation",
    };
  }
  const createdAt = TimestampSchema.safeParse(obj["createdAt"]);
  if (!createdAt.success) {
    return { ok: false, reason: "Invalid createdAt timestamp" };
  }

  return {
    ok: true,
    credential: {
      version: PRODUCER_SESSION_SCHEMA_VERSION,
      sessionId: sessionId.data,
      pid,
      host: DEFAULT_BRIDGE_HOST,
      port,
      wsUrl: expectedWsUrl,
      httpUrl: expectedHttpUrl,
      protocolVersion: PROTOCOL_VERSION,
      producerToken,
      createdAt: createdAt.data,
    },
  };
}

/**
 * Reads producer-session.json strictly read-only after verifying Windows NTFS ACLs
 * on both the containing directory and the credential file.
 * Never persists the credential into Obsidian Plugin.saveData() or inside the Vault.
 */
export function readProducerSessionCredential(options?: {
  readonly filePath?: string;
  readonly aclVerifier?: CredentialAclVerifier;
}): SessionCredentialReadResult {
  let filePath: string;
  try {
    filePath = resolveProducerSessionFilePath(options?.filePath);
  } catch (error) {
    return {
      ok: false,
      code: "SESSION_PATH_UNSAFE",
      reason: error instanceof Error ? error.message : "Unable to resolve session path",
      filePath: "",
    };
  }

  if (!existsSync(filePath)) {
    return {
      ok: false,
      code: "SESSION_FILE_NOT_FOUND",
      reason: `Producer session file not found at "${filePath}"`,
      filePath,
    };
  }

  const dirPath = dirname(filePath);
  try {
    if (lstatSync(dirPath).isSymbolicLink() || lstatSync(filePath).isSymbolicLink()) {
      return {
        ok: false,
        code: "SESSION_PATH_UNSAFE",
        reason: "Refusing to read symbolic link producer session credential",
        filePath,
      };
    }
  } catch {
    return {
      ok: false,
      code: "SESSION_PATH_UNSAFE",
      reason: "Unable to inspect producer session file metadata",
      filePath,
    };
  }

  const verifier = options?.aclVerifier ?? createWindowsCredentialAclVerifier();
  let identity: WindowsIdentity;
  try {
    identity = verifier.getCurrentIdentity();
  } catch (error) {
    return {
      ok: false,
      code: "SESSION_ACL_INVALID",
      reason: error instanceof Error ? error.message : "Failed to inspect Windows identity",
      filePath,
    };
  }

  let directoryAcl: SessionAclCheck;
  let fileAcl: SessionAclCheck;
  try {
    directoryAcl = verifier.verifyPath(dirPath, identity);
    fileAcl = verifier.verifyPath(filePath, identity);
  } catch (error) {
    return {
      ok: false,
      code: "SESSION_ACL_INVALID",
      reason: error instanceof Error ? error.message : "Failed to verify Windows NTFS ACLs",
      filePath,
    };
  }

  if (!directoryAcl.ok) {
    return {
      ok: false,
      code: "SESSION_ACL_INVALID",
      reason: `Session directory ACL invalid: ${directoryAcl.reason ?? "unknown"}`,
      filePath,
    };
  }
  if (!fileAcl.ok) {
    return {
      ok: false,
      code: "SESSION_ACL_INVALID",
      reason: `Session file ACL invalid: ${fileAcl.reason ?? "unknown"}`,
      filePath,
    };
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return {
      ok: false,
      code: "SESSION_PAYLOAD_INVALID",
      reason: "Producer session file contains malformed JSON",
      filePath,
    };
  }

  const validated = validateCredentialPayload(parsedJson);
  if (!validated.ok) {
    return {
      ok: false,
      code: "SESSION_PAYLOAD_INVALID",
      reason: validated.reason,
      filePath,
    };
  }

  return {
    ok: true,
    filePath,
    credential: validated.credential,
    directoryAcl,
    fileAcl,
  };
}
