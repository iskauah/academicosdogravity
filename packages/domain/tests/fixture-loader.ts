import { readdirSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { RawVaultFile, SnapshotBuildContext } from "../src/index.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "../../..");

export const FIXTURE_TEST_VAULT_DIR = resolve(REPO_ROOT, "fixtures/test-vault");
export const FIXTURE_EDGE_CASES_DIR = resolve(
  REPO_ROOT,
  "fixtures/edge-cases",
);

export function loadSyntheticFixtureDirectory(
  directory: string,
): RawVaultFile[] {
  const results: RawVaultFile[] = [];

  function walk(currentDir: string): void {
    const entries = readdirSync(currentDir, { withFileTypes: true }).sort(
      (a, b) => a.name.localeCompare(b.name),
    );

    for (const entry of entries) {
      const fullPath = resolve(currentDir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile()) {
        const relPath = relative(directory, fullPath).replaceAll("\\", "/");
        results.push({
          path: relPath,
          rawContent: readFileSync(fullPath, "utf8"),
        });
      }
    }
  }

  walk(directory);
  return results;
}

export function createDeterministicContext(
  overrides?: Partial<SnapshotBuildContext>,
): SnapshotBuildContext {
  return {
    vault: {
      vaultId: "synthetic-vault-01",
      vaultName: "test-vault",
      obsidianVersion: "1.15.1",
      pluginVersion: "0.0.1",
    },
    messageId: "11111111-1111-4111-8111-111111111111",
    snapshotId: "22222222-2222-4222-8222-222222222222",
    timestamp: "2026-12-09T22:30:00.000Z",
    sequence: 1,
    referenceDate: "2026-12-09",
    ...overrides,
  };
}
