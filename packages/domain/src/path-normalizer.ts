import type { VaultPath } from "@academic-os/contracts";
import type { DomainDiagnostic } from "./types.js";

const WINDOWS_DRIVE_REGEX = /^[A-Za-z]:[\\/]/;
const MAX_VAULT_PATH_LENGTH = 512;

export type PathNormalizationResult =
  | { readonly ok: true; readonly path: VaultPath }
  | { readonly ok: false; readonly diagnostic: DomainDiagnostic };

export function compareStringsDeterministic(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

export function normalizeUnicodeNfc(value: string): string {
  return value.normalize("NFC");
}

export function normalizeVaultPath(rawPath: string): PathNormalizationResult {
  const nfc = normalizeUnicodeNfc(rawPath);

  if (nfc.trim().length === 0) {
    return {
      ok: false,
      diagnostic: {
        category: "structural_error",
        code: "INVALID_PATH",
        message: "Vault path cannot be empty or whitespace-only",
        path: rawPath,
      },
    };
  }

  if (nfc.includes("\0")) {
    return {
      ok: false,
      diagnostic: {
        category: "structural_error",
        code: "INVALID_PATH",
        message: "Vault path cannot contain null bytes",
        path: rawPath,
      },
    };
  }

  const trimmed = nfc.trim();

  if (
    WINDOWS_DRIVE_REGEX.test(trimmed) ||
    trimmed.startsWith("\\\\") ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\")
  ) {
    return {
      ok: false,
      diagnostic: {
        category: "structural_error",
        code: "INVALID_PATH",
        message: `Vault path must be relative, received absolute path "${rawPath}"`,
        path: rawPath,
      },
    };
  }

  let posix = trimmed.replaceAll("\\", "/");
  while (posix.startsWith("./")) {
    posix = posix.slice(2);
  }

  if (posix.length === 0 || posix.endsWith("/")) {
    return {
      ok: false,
      diagnostic: {
        category: "structural_error",
        code: "INVALID_PATH",
        message: `Vault path cannot be empty or end with a separator: "${rawPath}"`,
        path: rawPath,
      },
    };
  }

  if (posix.length > MAX_VAULT_PATH_LENGTH) {
    return {
      ok: false,
      diagnostic: {
        category: "structural_error",
        code: "INVALID_PATH",
        message: `Vault path exceeds maximum length of ${MAX_VAULT_PATH_LENGTH} characters`,
        path: rawPath,
      },
    };
  }

  const segments = posix.split("/");
  for (const segment of segments) {
    if (segment.length === 0 || segment === "." || segment === "..") {
      return {
        ok: false,
        diagnostic: {
          category: "structural_error",
          code: "INVALID_PATH",
          message: `Vault path contains invalid or traversal segment "${segment}" in "${rawPath}"`,
          path: rawPath,
        },
      };
    }
  }

  return { ok: true, path: posix };
}

export function getPathSegments(normalizedPath: VaultPath): readonly string[] {
  return normalizedPath.split("/");
}

export function getBasename(normalizedPath: VaultPath): string {
  const segments = getPathSegments(normalizedPath);
  return segments[segments.length - 1] ?? normalizedPath;
}

export function getBasenameWithoutMd(normalizedPath: VaultPath): string {
  const base = getBasename(normalizedPath);
  return base.toLowerCase().endsWith(".md") ? base.slice(0, -3) : base;
}

export function isMarkdownFilePath(normalizedPath: VaultPath): boolean {
  return normalizedPath.toLowerCase().endsWith(".md");
}
