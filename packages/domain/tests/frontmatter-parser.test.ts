import { describe, expect, it } from "vitest";
import {
  normalizeYamlDate,
  normalizeYamlGrade,
  normalizeYamlTime,
  normalizeYamlWeightPercent,
  parseMarkdownFrontmatter,
} from "../src/index.js";

describe("Frontmatter YAML Parser and Field Normalizers", () => {
  it("parses mixed YAML types (strings, numbers, booleans, nulls, inline arrays, block lists, comments)", () => {
    const markdown = [
      "---",
      'pasta: "[[contabilidade financeira i]]"',
      "cadeira: contabilidade financeira i",
      "data_avaliacao: 2026-11-25 # comentário inline",
      "peso: 40",
      "nota: 15.5",
      "publicada: true",
      "vazio:",
      "tags: [exame, snc]",
      "topicos:",
      '  - "balanço"',
      "  - demonstração dos resultados",
      "---",
      "",
      "Corpo da nota.",
    ].join("\r\n");

    const parsed = parseMarkdownFrontmatter(
      markdown,
      "contabilidade financeira i/1.ª frequência.md",
    );

    expect(parsed.ok).toBe(true);
    expect(parsed.hasFrontmatter).toBe(true);
    expect(parsed.diagnostics).toHaveLength(0);
    expect(parsed.properties).toEqual({
      pasta: "[[contabilidade financeira i]]",
      cadeira: "contabilidade financeira i",
      data_avaliacao: "2026-11-25",
      peso: 40,
      nota: 15.5,
      publicada: true,
      vazio: null,
      tags: ["exame", "snc"],
      topicos: ["balanço", "demonstração dos resultados"],
    });
  });

  it("reports MALFORMED_FRONTMATTER when YAML block is unclosed or contains invalid entries", () => {
    const unclosed = "---\npeso: 30%\ndata_avaliacao: 2026-12-20\nSem fecho.";
    const unclosedResult = parseMarkdownFrontmatter(unclosed, "gestão/bad.md");
    expect(unclosedResult.ok).toBe(false);
    expect(unclosedResult.diagnostics[0]?.category).toBe("structural_error");
    expect(unclosedResult.diagnostics[0]?.code).toBe("MALFORMED_FRONTMATTER");

    const invalidLine = '---\npeso: "30%\nlinha_sem_dois_pontos\n---\n';
    const invalidLineResult = parseMarkdownFrontmatter(
      invalidLine,
      "gestão/bad2.md",
    );
    expect(invalidLineResult.ok).toBe(false);
    expect(invalidLineResult.diagnostics).toHaveLength(2);
  });

  it("handles non-string YAML values (Date objects, numbers, booleans) safely without assuming strings", () => {
    const utcDate = new Date(Date.UTC(2026, 11, 20));
    expect(normalizeYamlDate(utcDate)).toEqual({
      status: "ok",
      value: "2026-12-20",
    });
    expect(normalizeYamlDate("2026-12-20")).toEqual({
      status: "ok",
      value: "2026-12-20",
    });
    expect(normalizeYamlDate("2026-02-30").status).toBe("invalid");
    expect(normalizeYamlDate("20-12-2026").status).toBe("invalid");
    expect(normalizeYamlDate(20261220).status).toBe("invalid");

    expect(normalizeYamlWeightPercent(40)).toEqual({ status: "ok", value: 40 });
    expect(normalizeYamlWeightPercent("30%")).toEqual({
      status: "ok",
      value: 30,
    });
    expect(normalizeYamlWeightPercent("33.5%")).toEqual({
      status: "ok",
      value: 33.5,
    });
    expect(normalizeYamlWeightPercent(0).status).toBe("invalid");
    expect(normalizeYamlWeightPercent(-15).status).toBe("invalid");
    expect(normalizeYamlWeightPercent("101%").status).toBe("invalid");
    expect(normalizeYamlWeightPercent("30,5%").status).toBe("invalid");
    expect(normalizeYamlWeightPercent(true).status).toBe("invalid");

    expect(normalizeYamlGrade(null)).toEqual({ status: "ok", value: null });
    expect(normalizeYamlGrade(15.5)).toEqual({ status: "ok", value: 15.5 });
    expect(normalizeYamlGrade("14")).toEqual({ status: "ok", value: 14 });
    expect(normalizeYamlGrade(21).status).toBe("invalid");
    expect(normalizeYamlGrade(-1).status).toBe("invalid");
    expect(normalizeYamlGrade("aprovado").status).toBe("invalid");

    expect(normalizeYamlTime("09:30")).toEqual({
      status: "ok",
      value: "09:30",
    });
    expect(normalizeYamlTime("25:00").status).toBe("invalid");
    expect(normalizeYamlTime(570).status).toBe("invalid");
  });
});
