import { copyFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import esbuild from "esbuild";

const __dirname = dirname(fileURLToPath(import.meta.url));
const outDir = resolve(__dirname, "dist");

mkdirSync(outDir, { recursive: true });

await esbuild.build({
  entryPoints: [resolve(__dirname, "src/main.ts")],
  outfile: resolve(outDir, "main.js"),
  bundle: true,
  format: "cjs",
  platform: "node",
  target: "es2022",
  sourcemap: true,
  logLevel: "info",
  conditions: ["@academic-os/source"],
  external: [
    "obsidian",
    "electron",
    "bufferutil",
    "utf-8-validate",
    "@codemirror/autocomplete",
    "@codemirror/collab",
    "@codemirror/commands",
    "@codemirror/language",
    "@codemirror/lint",
    "@codemirror/search",
    "@codemirror/state",
    "@codemirror/view",
    "@lezer/common",
    "@lezer/highlight",
    "@lezer/lr",
  ],
});

copyFileSync(
  resolve(__dirname, "manifest.json"),
  resolve(outDir, "manifest.json"),
);
