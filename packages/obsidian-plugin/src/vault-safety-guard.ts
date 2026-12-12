import { existsSync, realpathSync } from "node:fs";
import { basename, resolve, sep } from "node:path";
import { normalizeUnicodeNfc } from "@academic-os/domain";

/**
 * Known production Vault path segments & names that MUST NEVER be accessed during PoC v0.1.
 * Evaluated purely lexically against candidate vault paths (the production Vault is NEVER probed on disk).
 */
export const PRODUCTION_VAULT_NAME = "faculdade" as const;
const PRODUCTION_VAULT_SUFFIX_SEGMENTS = [
  "documents",
  "insights",
  "faculdade",
] as const;

export interface VaultSafetyCheckInput {
  readonly vaultName: string | null | undefined;
  readonly vaultBasePath: string | null | undefined;
  readonly sessionFilePath?: string | undefined;
  readonly additionalBlockedPaths?: readonly string[] | undefined;
}

export type VaultSafetyCheckResult =
  | {
      readonly allowed: true;
      readonly canonicalVaultPath: string;
      readonly normalizedVaultName: string;
    }
  | {
      readonly allowed: false;
      readonly code:
        | "AMBIGUOUS_VAULT_IDENTITY"
        | "PRODUCTION_VAULT_BLOCKED"
        | "CREDENTIAL_INSIDE_VAULT_BLOCKED";
      readonly reason: string;
    };

function canonicalizePathLexically(rawPath: string): string {
  const resolved = normalizeUnicodeNfc(resolve(rawPath));
  const withoutTrailing =
    resolved.length > 3 ? resolved.replace(/[\\/]+$/, "") : resolved;
  return process.platform === "win32"
    ? withoutTrailing.toLowerCase()
    : withoutTrailing;
}

function canonicalizeCandidatePath(rawPath: string): string {
  const lexical = resolve(rawPath);
  let effective = lexical;
  try {
    if (existsSync(lexical)) {
      effective = realpathSync(lexical);
    }
  } catch {
    effective = lexical;
  }
  return canonicalizePathLexically(effective);
}

function isSameOrNestedPath(parent: string, child: string): boolean {
  if (parent === child) {
    return true;
  }
  const normalizedSep = sep.toLowerCase();
  const prefix = parent.endsWith(normalizedSep)
    ? parent
    : `${parent}${normalizedSep}`;
  return child.startsWith(prefix);
}

function matchesProductionVaultPath(canonicalPath: string): boolean {
  const segments = canonicalPath
    .split(/[\\/]+/)
    .filter((segment) => segment.length > 0);

  for (
    let i = 0;
    i <= segments.length - PRODUCTION_VAULT_SUFFIX_SEGMENTS.length;
    i += 1
  ) {
    if (
      segments[i] === PRODUCTION_VAULT_SUFFIX_SEGMENTS[0] &&
      segments[i + 1] === PRODUCTION_VAULT_SUFFIX_SEGMENTS[1] &&
      segments[i + 2] === PRODUCTION_VAULT_SUFFIX_SEGMENTS[2]
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Enforces strict production Vault protection and rejects any ambiguous Vault identity.
 * Never reads or touches the production Vault directory.
 */
export function evaluateVaultSafety(
  input: VaultSafetyCheckInput,
): VaultSafetyCheckResult {
  const rawName = input.vaultName?.trim();
  const rawBasePath = input.vaultBasePath?.trim();

  if (
    rawName === undefined ||
    rawName.length === 0 ||
    rawBasePath === undefined ||
    rawBasePath.length === 0
  ) {
    return {
      allowed: false,
      code: "AMBIGUOUS_VAULT_IDENTITY",
      reason:
        "Cannot safely identify Vault name or filesystem base path; aborting to protect production data",
    };
  }

  const normalizedVaultName = normalizeUnicodeNfc(rawName);
  const canonicalVaultPath = canonicalizeCandidatePath(rawBasePath);
  const folderName = normalizeUnicodeNfc(basename(canonicalVaultPath)).toLowerCase();

  // 1. Block by production vault name ("faculdade")
  if (
    normalizedVaultName.toLowerCase() === PRODUCTION_VAULT_NAME ||
    folderName === PRODUCTION_VAULT_NAME
  ) {
    return {
      allowed: false,
      code: "PRODUCTION_VAULT_BLOCKED",
      reason: `Refused to attach to protected production Vault "${normalizedVaultName}"`,
    };
  }

  // 2. Block by production vault path hierarchy (Documents/Insights/faculdade)
  if (matchesProductionVaultPath(canonicalVaultPath)) {
    return {
      allowed: false,
      code: "PRODUCTION_VAULT_BLOCKED",
      reason: "Refused to attach to path inside the protected production Vault",
    };
  }

  // 3. Block if vault path is an ancestor or descendant of any explicitly blocked path
  const blockedPaths = input.additionalBlockedPaths ?? [];
  for (const blocked of blockedPaths) {
    const canonicalBlocked = canonicalizePathLexically(blocked);
    if (
      isSameOrNestedPath(canonicalBlocked, canonicalVaultPath) ||
      isSameOrNestedPath(canonicalVaultPath, canonicalBlocked)
    ) {
      return {
        allowed: false,
        code: "PRODUCTION_VAULT_BLOCKED",
        reason: "Refused to attach to a blocked Vault directory",
      };
    }
  }

  // 4. Ensure producer session file is NEVER stored inside the Vault directory
  if (
    input.sessionFilePath !== undefined &&
    input.sessionFilePath.trim().length > 0
  ) {
    const canonicalSessionPath = canonicalizePathLexically(input.sessionFilePath);
    if (isSameOrNestedPath(canonicalVaultPath, canonicalSessionPath)) {
      return {
        allowed: false,
        code: "CREDENTIAL_INSIDE_VAULT_BLOCKED",
        reason:
          "Producer session credential path must never reside inside a Vault directory",
      };
    }
  }

  return {
    allowed: true,
    canonicalVaultPath,
    normalizedVaultName,
  };
}
