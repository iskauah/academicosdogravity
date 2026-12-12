import { resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    conditions: ["@academic-os/source"],
    alias: {
      "@academic-os/contracts": resolve(
        __dirname,
        "packages/contracts/src/index.ts",
      ),
      "@academic-os/domain": resolve(__dirname, "packages/domain/src/index.ts"),
    },
  },
  server: {
    port: 3000,
    hmr: false,
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
  },
});
