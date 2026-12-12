import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    conditions: ["@academic-os/source"],
  },
  test: {
    environment: "node",
    include: [
      "packages/*/src/**/*.test.ts",
      "packages/*/tests/**/*.test.ts",
    ],
    passWithNoTests: false,
  },
});
