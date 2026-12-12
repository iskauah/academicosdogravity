import { describe, expect, it } from "vitest";
import {
  createCourseCatalog,
  normalizeVaultPath,
  scanVaultFiles,
} from "../src/index.js";

describe("Path Normalization and Vault Scanner", () => {
  it("normalizes Windows separators, leading './', and NFD Unicode to canonical POSIX NFC", () => {
    const nfdInput =
      "./gesta\u0303o\\estudo auto\u0301nomo\\revisa\u0303o de 04-12-2026 a\u0300s 16h15.md";
    const result = normalizeVaultPath(nfdInput);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.path).toBe(
        "gestão/estudo autónomo/revisão de 04-12-2026 às 16h15.md",
      );
      expect(result.path).toBe(result.path.normalize("NFC"));
    }
  });

  it("rejects absolute, traversal, empty, trailing-slash, and null-byte paths", () => {
    const invalidPaths = [
      "",
      "   ",
      "/contabilidade e sociedade/nota.md",
      "C:\\Users\\iskau\\nota.md",
      "\\\\server\\share\\nota.md",
      "../fora.md",
      "gestão/../microeconomia/nota.md",
      "gestão/./nota.md",
      "gestão//nota.md",
      "gestão/",
      "gestão/nota\0.md",
    ];

    for (const badPath of invalidPaths) {
      const result = normalizeVaultPath(badPath);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.diagnostic.category).toBe("structural_error");
        expect(result.diagnostic.code).toBe("INVALID_PATH");
      }
    }
  });

  it("excludes Templates/, _Index_of_*, attachments, hidden system paths, and non-Markdown files with explicit diagnostics", () => {
    const catalog = createCourseCatalog();
    const scan = scanVaultFiles(
      [
        { path: "Templates/Nota de aula.md", rawContent: "" },
        { path: "_Index_of_test-vault.md", rawContent: "" },
        {
          path: "contabilidade e sociedade/_Index_of_contabilidade e sociedade.md",
          rawContent: "",
        },
        {
          path: "contabilidade e sociedade/anexos/esquema.png",
          rawContent: "",
        },
        {
          path: "contabilidade e sociedade/anexos/desenho.excalidraw.md",
          rawContent: "",
        },
        { path: ".obsidian/app.json", rawContent: "{}" },
        { path: "gestão/slides.csv", rawContent: "a,b" },
        { path: "Hoje.md", rawContent: "# Hoje" },
        {
          path: "gesta\u0303o/frequência exemplo 50%.md",
          rawContent: "---\npeso: 50%\n---",
        },
      ],
      catalog,
    );

    expect(scan.notes).toHaveLength(1);
    expect(scan.notes[0]?.notePath).toBe("gestão/frequência exemplo 50%.md");
    expect(scan.notes[0]?.folderCourseId).toBe("gestão");

    const codes = scan.diagnostics.map((d) => d.code);
    expect(codes).toContain("EXCLUDED_TEMPLATE");
    expect(codes).toContain("EXCLUDED_INDEX_NOTE");
    expect(codes).toContain("EXCLUDED_ATTACHMENT");
    expect(codes).toContain("EXCLUDED_SYSTEM_PATH");
    expect(codes).toContain("NON_MARKDOWN_FILE");
    expect(codes).toContain("IGNORED_NON_ACADEMIC_NOTE");
    expect(scan.diagnostics.every((d) => d.category === "ignored_note")).toBe(
      true,
    );
  });

  it("flags duplicate normalized paths (e.g. NFC vs NFD collision) as structural_error", () => {
    const catalog = createCourseCatalog();
    const scan = scanVaultFiles(
      [
        { path: "gestão/nota.md", rawContent: "" },
        { path: "gesta\u0303o/nota.md", rawContent: "" },
      ],
      catalog,
    );

    expect(scan.notes).toHaveLength(1);
    expect(
      scan.diagnostics.some(
        (d) =>
          d.category === "structural_error" &&
          d.code === "DUPLICATE_NOTE_PATH",
      ),
    ).toBe(true);
  });
});
