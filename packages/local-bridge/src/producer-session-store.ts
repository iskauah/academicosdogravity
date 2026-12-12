import { execFileSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  MessageIdSchema,
  PROTOCOL_VERSION,
  TimestampSchema,
  type MessageId,
  type Timestamp,
} from "@academic-os/contracts";
import { timingSafeTokenEquals, validateProvidedToken } from "./auth.js";
import {
  DEFAULT_BRIDGE_HOST,
  type AclAceEntry,
  type AclVerificationResult,
  type SessionAclProvider,
  type WindowsIdentityInfo,
} from "./types.js";

export type {
  AclAceEntry,
  AclVerificationResult,
  SessionAclProvider,
  WindowsIdentityInfo,
};

export const PRODUCER_SESSION_SCHEMA_VERSION = 1 as const;
export const DEFAULT_SESSION_DIR_NAME = "academic-os" as const;
export const DEFAULT_PRODUCER_SESSION_FILENAME = "producer-session.json" as const;

export interface ProducerSessionRecord {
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

const ALLOWED_SESSION_KEYS = new Set<string>([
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

export type ProducerSessionParseResult =
  | { readonly ok: true; readonly data: ProducerSessionRecord }
  | { readonly ok: false; readonly reason: string };

export function parseProducerSessionRecord(
  raw: unknown,
): ProducerSessionParseResult {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, reason: "Producer session payload must be a JSON object" };
  }

  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_SESSION_KEYS.has(key)) {
      return {
        ok: false,
        reason: `Unexpected property "${key}" in producer session record`,
      };
    }
  }

  if (obj["version"] !== PRODUCER_SESSION_SCHEMA_VERSION) {
    return {
      ok: false,
      reason: `Unsupported producer session schema version "${String(obj["version"])}"`,
    };
  }

  const sessionId = MessageIdSchema.safeParse(obj["sessionId"]);
  if (!sessionId.success) {
    return { ok: false, reason: "Invalid sessionId UUID in producer session record" };
  }

  const pid = obj["pid"];
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
    return { ok: false, reason: "Invalid pid in producer session record" };
  }

  if (obj["host"] !== DEFAULT_BRIDGE_HOST) {
    return {
      ok: false,
      reason: `Host must be strictly "${DEFAULT_BRIDGE_HOST}"`,
    };
  }

  const port = obj["port"];
  if (
    typeof port !== "number" ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  ) {
    return { ok: false, reason: "Invalid port in producer session record" };
  }

  const expectedWsUrl = `ws://${DEFAULT_BRIDGE_HOST}:${port}/ws`;
  const expectedHttpUrl = `http://${DEFAULT_BRIDGE_HOST}:${port}`;
  if (obj["wsUrl"] !== expectedWsUrl) {
    return { ok: false, reason: `wsUrl must match "${expectedWsUrl}"` };
  }
  if (obj["httpUrl"] !== expectedHttpUrl) {
    return { ok: false, reason: `httpUrl must match "${expectedHttpUrl}"` };
  }

  if (obj["protocolVersion"] !== PROTOCOL_VERSION) {
    return {
      ok: false,
      reason: `Incompatible protocolVersion "${String(obj["protocolVersion"])}"; expected "${PROTOCOL_VERSION}"`,
    };
  }

  const rawToken = obj["producerToken"];
  if (typeof rawToken !== "string") {
    return { ok: false, reason: "Missing producerToken in producer session record" };
  }
  let producerToken: string;
  try {
    producerToken = validateProvidedToken(rawToken, "Producer session token");
  } catch {
    return {
      ok: false,
      reason: "producerToken does not satisfy minimum 256-bit entropy requirements",
    };
  }

  const createdAt = TimestampSchema.safeParse(obj["createdAt"]);
  if (!createdAt.success) {
    return { ok: false, reason: "Invalid createdAt timestamp in producer session record" };
  }

  return {
    ok: true,
    data: {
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

const INHERITED_FLAG_REGEX = /\(I\)/i;
const DENY_FLAG_REGEX = /\(N\)|\(DENY\)/i;

export function resolveDefaultProducerSessionPath(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const localAppData = env["LOCALAPPDATA"]?.trim();
  if (localAppData === undefined || localAppData.length === 0) {
    throw new Error(
      "LOCALAPPDATA environment variable is required to resolve the secure producer session path on Windows",
    );
  }
  return resolve(
    join(
      localAppData,
      DEFAULT_SESSION_DIR_NAME,
      DEFAULT_PRODUCER_SESSION_FILENAME,
    ),
  );
}

export function getCurrentWindowsIdentity(): WindowsIdentityInfo {
  const output = execFileSync("whoami.exe", ["/user", "/fo", "csv", "/nh"], {
    encoding: "utf8",
    windowsHide: true,
  }).trim();

  const match = /^"([^"]+)","([^"]+)"$/.exec(output);
  if (match?.[1] === undefined || match[2] === undefined) {
    throw new Error(
      "Failed to resolve current Windows user identity via whoami.exe",
    );
  }

  return {
    accountName: match[1].trim(),
    sid: match[2].trim(),
  };
}

export function parseIcaclsOutput(
  targetPath: string,
  rawOutput: string,
): readonly AclAceEntry[] {
  const normalizedTarget = targetPath.toLowerCase();
  const lines = rawOutput.split(/\r?\n/);
  const entries: AclAceEntry[] = [];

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
      const lowerLine = rawLine.toLowerCase();
      if (lowerLine.startsWith(normalizedTarget)) {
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

function isAuthorizedPrincipal(
  principal: string,
  identity: WindowsIdentityInfo,
): boolean {
  const normalized = principal.trim().toLowerCase();
  const accountLower = identity.accountName.trim().toLowerCase();
  const sidLower = identity.sid.trim().toLowerCase();
  return (
    normalized === accountLower ||
    normalized === sidLower ||
    normalized === `*${sidLower}`
  );
}

export function evaluateWindowsNtfsAclEntries(
  entries: readonly AclAceEntry[],
  identity: WindowsIdentityInfo,
): AclVerificationResult {
  if (entries.length === 0) {
    return {
      ok: false,
      reason: "No NTFS ACE entries could be parsed from icacls output",
      entries,
      unauthorizedPrincipals: [],
      hasInheritedEntries: false,
    };
  }

  const unauthorizedPrincipals: string[] = [];
  let hasAuthorizedOwner = false;
  let hasInheritedEntries = false;
  let hasDenyOrNone = false;

  for (const entry of entries) {
    if (entry.inherited) {
      hasInheritedEntries = true;
    }
    if (DENY_FLAG_REGEX.test(entry.permissions)) {
      hasDenyOrNone = true;
    }
    if (isAuthorizedPrincipal(entry.principal, identity)) {
      hasAuthorizedOwner = true;
    } else {
      unauthorizedPrincipals.push(entry.principal);
    }
  }

  if (unauthorizedPrincipals.length > 0) {
    return {
      ok: false,
      reason: `NTFS ACL grants access to unauthorized principal(s): ${unauthorizedPrincipals.join(", ")}`,
      entries,
      unauthorizedPrincipals,
      hasInheritedEntries,
    };
  }

  if (hasInheritedEntries) {
    return {
      ok: false,
      reason:
        "NTFS ACL still contains inherited ACE entries; inheritance must be disabled",
      entries,
      unauthorizedPrincipals,
      hasInheritedEntries,
    };
  }

  if (hasDenyOrNone) {
    return {
      ok: false,
      reason: "NTFS ACL contains unexpected DENY/NONE permissions",
      entries,
      unauthorizedPrincipals,
      hasInheritedEntries,
    };
  }

  if (!hasAuthorizedOwner) {
    return {
      ok: false,
      reason: `NTFS ACL does not include authorized Windows user "${identity.accountName}"`,
      entries,
      unauthorizedPrincipals,
      hasInheritedEntries,
    };
  }

  return {
    ok: true,
    principal: identity.accountName,
    entries,
    unauthorizedPrincipals: [],
    hasInheritedEntries: false,
  };
}

export function createWindowsNtfsAclProvider(): SessionAclProvider {
  return {
    getCurrentIdentity: getCurrentWindowsIdentity,
    restrictPath(
      targetPath: string,
      kind: "directory" | "file",
      identity: WindowsIdentityInfo,
    ): void {
      if (process.platform !== "win32") {
        throw new Error(
          `Windows NTFS ACL enforcement is required on win32; unsupported platform "${process.platform}"`,
        );
      }
      const grantSpec =
        kind === "directory"
          ? `*${identity.sid}:(OI)(CI)F`
          : `*${identity.sid}:F`;

      execFileSync(
        "icacls.exe",
        [targetPath, "/inheritance:r", "/grant:r", grantSpec],
        {
          encoding: "utf8",
          windowsHide: true,
        },
      );
    },
    verifyPath(
      targetPath: string,
      _kind: "directory" | "file",
      identity: WindowsIdentityInfo,
    ): AclVerificationResult {
      if (process.platform !== "win32") {
        return {
          ok: false,
          reason: `Windows NTFS ACL verification is required on win32; unsupported platform "${process.platform}"`,
          entries: [],
          unauthorizedPrincipals: [],
          hasInheritedEntries: false,
        };
      }
      const rawOutput = execFileSync("icacls.exe", [targetPath], {
        encoding: "utf8",
        windowsHide: true,
      });
      const entries = parseIcaclsOutput(targetPath, rawOutput);
      return evaluateWindowsNtfsAclEntries(entries, identity);
    },
  };
}

export type SessionRemoveOutcome =
  | "deleted"
  | "skipped_not_found"
  | "skipped_different_owner"
  | "skipped_unreadable";

export interface ProducerSessionStoreOptions {
  readonly filePath?: string;
  readonly aclProvider?: SessionAclProvider;
}

export class ProducerSessionStore {
  readonly #filePath: string;
  readonly #aclProvider: SessionAclProvider;

  constructor(options: ProducerSessionStoreOptions = {}) {
    this.#filePath = resolve(
      options.filePath ?? resolveDefaultProducerSessionPath(),
    );
    this.#aclProvider = options.aclProvider ?? createWindowsNtfsAclProvider();
  }

  getFilePath(): string {
    return this.#filePath;
  }

  /**
   * Publishes producer-session.json atomically and verifies strict Windows NTFS ACLs
   * on BOTH the parent directory and the session file. Fails closed on any ACL violation.
   */
  writeAtomically(record: ProducerSessionRecord): AclVerificationResult {
    const parsed = parseProducerSessionRecord(record);
    if (!parsed.ok) {
      throw new Error(`Invalid producer session record: ${parsed.reason}`);
    }
    const validated = parsed.data;
    const identity = this.#aclProvider.getCurrentIdentity();
    const dirPath = dirname(this.#filePath);

    mkdirSync(dirPath, { recursive: true, mode: 0o700 });
    if (lstatSync(dirPath).isSymbolicLink()) {
      throw new Error(
        `Refusing to write producer session inside symbolic link directory "${dirPath}"`,
      );
    }

    // 1. Restrict and verify parent directory NTFS ACL BEFORE writing any secret bytes
    this.#aclProvider.restrictPath(dirPath, "directory", identity);
    const dirAcl = this.#aclProvider.verifyPath(dirPath, "directory", identity);
    if (!dirAcl.ok) {
      throw new Error(
        `Producer session directory failed NTFS ACL verification: ${dirAcl.reason ?? "unknown reason"}`,
      );
    }

    if (
      existsSync(this.#filePath) &&
      lstatSync(this.#filePath).isSymbolicLink()
    ) {
      throw new Error(
        `Refusing to overwrite symbolic link session file "${this.#filePath}"`,
      );
    }

    // 2. Write payload exclusively to a sibling temporary file inside the protected directory
    const tempPath = `${this.#filePath}.${validated.sessionId}.tmp`;
    const serialized = `${JSON.stringify(validated, null, 2)}\n`;
    let fd: number | undefined;
    try {
      fd = openSync(tempPath, "wx", 0o600);
      writeFileSync(fd, serialized, "utf8");
      fsyncSync(fd);
      closeSync(fd);
      fd = undefined;

      // 3. Restrict and verify temporary file ACL BEFORE atomic rename
      this.#aclProvider.restrictPath(tempPath, "file", identity);
      const tmpAcl = this.#aclProvider.verifyPath(tempPath, "file", identity);
      if (!tmpAcl.ok) {
        throw new Error(
          `Temporary producer session file failed NTFS ACL verification: ${tmpAcl.reason ?? "unknown reason"}`,
        );
      }

      // 4. Atomic rename into final path
      renameSync(tempPath, this.#filePath);

      // 5. Final ACL verification on target path
      const finalAcl = this.#aclProvider.verifyPath(
        this.#filePath,
        "file",
        identity,
      );
      if (!finalAcl.ok) {
        try {
          unlinkSync(this.#filePath);
        } catch {
          // Best-effort cleanup
        }
        throw new Error(
          `Published producer session file failed NTFS ACL verification: ${finalAcl.reason ?? "unknown reason"}`,
        );
      }

      return finalAcl;
    } catch (error) {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          // ignore
        }
      }
      if (existsSync(tempPath)) {
        try {
          unlinkSync(tempPath);
        } catch {
          // ignore
        }
      }
      throw error;
    }
  }

  /**
   * Reads and validates producer-session.json after verifying NTFS ACLs on both directory and file.
   */
  readAndVerify(): {
    readonly record: ProducerSessionRecord;
    readonly directoryAcl: AclVerificationResult;
    readonly fileAcl: AclVerificationResult;
  } {
    const identity = this.#aclProvider.getCurrentIdentity();
    const dirPath = dirname(this.#filePath);

    if (!existsSync(this.#filePath)) {
      throw new Error(
        `Producer session file does not exist at "${this.#filePath}"`,
      );
    }

    if (
      lstatSync(dirPath).isSymbolicLink() ||
      lstatSync(this.#filePath).isSymbolicLink()
    ) {
      throw new Error(
        `Refusing to read symbolic link producer session path "${this.#filePath}"`,
      );
    }

    const directoryAcl = this.#aclProvider.verifyPath(
      dirPath,
      "directory",
      identity,
    );
    if (!directoryAcl.ok) {
      throw new Error(
        `Producer session directory has unsafe NTFS ACLs: ${directoryAcl.reason ?? "unknown reason"}`,
      );
    }

    const fileAcl = this.#aclProvider.verifyPath(
      this.#filePath,
      "file",
      identity,
    );
    if (!fileAcl.ok) {
      throw new Error(
        `Producer session file has unsafe NTFS ACLs: ${fileAcl.reason ?? "unknown reason"}`,
      );
    }

    const rawText = readFileSync(this.#filePath, "utf8");
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawText);
    } catch {
      throw new Error("Producer session file contains malformed JSON");
    }

    const parsed = parseProducerSessionRecord(parsedJson);
    if (!parsed.ok) {
      throw new Error(`Producer session file failed validation: ${parsed.reason}`);
    }

    return {
      record: parsed.data,
      directoryAcl,
      fileAcl,
    };
  }

  /**
   * Deletes producer-session.json ONLY if the file still belongs to the exact
   * Bridge sessionId and producerToken that is shutting down.
   * Never removes a newer Bridge instance's credential.
   */
  removeIfOwned(
    expectedSessionId: string,
    expectedProducerToken: string,
  ): SessionRemoveOutcome {
    if (!existsSync(this.#filePath)) {
      return "skipped_not_found";
    }
    if (lstatSync(this.#filePath).isSymbolicLink()) {
      return "skipped_unreadable";
    }

    let rawText: string;
    try {
      rawText = readFileSync(this.#filePath, "utf8");
    } catch {
      return "skipped_unreadable";
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawText);
    } catch {
      return "skipped_unreadable";
    }

    const parsed = parseProducerSessionRecord(parsedJson);
    if (!parsed.ok) {
      return "skipped_unreadable";
    }

    const sameSessionId = parsed.data.sessionId === expectedSessionId;
    const sameToken = timingSafeTokenEquals(
      expectedProducerToken,
      parsed.data.producerToken,
    );

    if (!sameSessionId || !sameToken) {
      return "skipped_different_owner";
    }

    try {
      unlinkSync(this.#filePath);
      return "deleted";
    } catch {
      return "skipped_not_found";
    }
  }
}
