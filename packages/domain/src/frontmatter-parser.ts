import {
  ContentHashSchema,
  IsoDateSchema,
  Time24hSchema,
  type ContentHash,
  type IsoDate,
  type Time24h,
  type VaultPath,
} from "@academic-os/contracts";
import { stripWikilinkWrapper } from "./course-mapper.js";
import {
  normalizeUnicodeNfc,
  normalizeVaultPath,
} from "./path-normalizer.js";
import type { DomainDiagnostic, RawVaultFile } from "./types.js";

const STRICT_NUMBER_REGEX = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;
const WEIGHT_STRING_REGEX = /^\s*(\d+(?:\.\d+)?)\s*(%?)\s*$/;
const GRADE_STRING_REGEX = /^\s*(\d+(?:\.\d+)?)\s*$/;

export interface ParsedFrontmatterResult {
  readonly ok: boolean;
  readonly hasFrontmatter: boolean;
  readonly properties: Readonly<Record<string, unknown>>;
  readonly diagnostics: readonly DomainDiagnostic[];
}

function unescapeDoubleQuoted(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === "\\" && i + 1 < raw.length) {
      const next = raw[i + 1];
      if (next === '"' || next === "\\") {
        out += next;
        i += 1;
        continue;
      }
      if (next === "n") {
        out += "\n";
        i += 1;
        continue;
      }
      if (next === "t") {
        out += "\t";
        i += 1;
        continue;
      }
    }
    out += ch;
  }
  return out;
}

function stripInlineYamlComment(value: string): string {
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle && value[i - 1] !== "\\") {
      inDouble = !inDouble;
    } else if (
      ch === "#" &&
      !inSingle &&
      !inDouble &&
      (i === 0 || value[i - 1] === " " || value[i - 1] === "\t")
    ) {
      return value.slice(0, i).trimEnd();
    }
  }

  return value.trimEnd();
}

function splitInlineArrayItems(inner: string): string[] | null {
  const items: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      current += ch;
    } else if (ch === '"' && !inSingle && inner[i - 1] !== "\\") {
      inDouble = !inDouble;
      current += ch;
    } else if (ch === "," && !inSingle && !inDouble) {
      items.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }

  if (inSingle || inDouble) {
    return null;
  }

  if (current.trim().length > 0 || items.length > 0) {
    items.push(current.trim());
  }

  return items;
}

type ScalarParseResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly reason: string };

function parseYamlScalar(rawValue: string): ScalarParseResult {
  const cleaned = stripInlineYamlComment(rawValue).trim();

  if (cleaned.length === 0 || cleaned === "null" || cleaned === "~") {
    return { ok: true, value: null };
  }

  if (cleaned.startsWith('"')) {
    if (cleaned.length < 2 || !cleaned.endsWith('"')) {
      return { ok: false, reason: "Unclosed double-quoted YAML string" };
    }
    return {
      ok: true,
      value: normalizeUnicodeNfc(unescapeDoubleQuoted(cleaned.slice(1, -1))),
    };
  }

  if (cleaned.startsWith("'")) {
    if (cleaned.length < 2 || !cleaned.endsWith("'")) {
      return { ok: false, reason: "Unclosed single-quoted YAML string" };
    }
    return {
      ok: true,
      value: normalizeUnicodeNfc(cleaned.slice(1, -1).replaceAll("''", "'")),
    };
  }

  if (cleaned.startsWith("[")) {
    if (!cleaned.endsWith("]")) {
      return { ok: false, reason: "Unclosed inline YAML array" };
    }
    const inner = cleaned.slice(1, -1).trim();
    if (inner.length === 0) {
      return { ok: true, value: [] };
    }
    const rawItems = splitInlineArrayItems(inner);
    if (rawItems === null) {
      return { ok: false, reason: "Malformed inline YAML array" };
    }
    const parsedItems: unknown[] = [];
    for (const item of rawItems) {
      const parsed = parseYamlScalar(item);
      if (!parsed.ok) {
        return parsed;
      }
      parsedItems.push(parsed.value);
    }
    return { ok: true, value: parsedItems };
  }

  if (cleaned === "true") {
    return { ok: true, value: true };
  }

  if (cleaned === "false") {
    return { ok: true, value: false };
  }

  if (STRICT_NUMBER_REGEX.test(cleaned)) {
    const parsedNumber = Number(cleaned);
    if (Number.isFinite(parsedNumber)) {
      return { ok: true, value: parsedNumber };
    }
  }

  return { ok: true, value: normalizeUnicodeNfc(cleaned) };
}

export function parseMarkdownFrontmatter(
  rawContent: string,
  notePath?: string,
): ParsedFrontmatterResult {
  const withoutBom = rawContent.startsWith("\uFEFF")
    ? rawContent.slice(1)
    : rawContent;
  const lines = withoutBom.replaceAll("\r\n", "\n").split("\n");

  if ((lines[0] ?? "").trim() !== "---") {
    return {
      ok: true,
      hasFrontmatter: false,
      properties: {},
      diagnostics: [],
    };
  }

  let closingIndex = -1;
  for (let i = 1; i < lines.length; i += 1) {
    const trimmed = (lines[i] ?? "").trim();
    if (trimmed === "---" || trimmed === "...") {
      closingIndex = i;
      break;
    }
  }

  if (closingIndex === -1) {
    return {
      ok: false,
      hasFrontmatter: true,
      properties: {},
      diagnostics: [
        {
          category: "structural_error",
          code: "MALFORMED_FRONTMATTER",
          message: "YAML frontmatter block is not closed with '---'",
          ...(notePath !== undefined ? { path: notePath } : {}),
        },
      ],
    };
  }

  const properties: Record<string, unknown> = {};
  const diagnostics: DomainDiagnostic[] = [];
  const yamlLines = lines.slice(1, closingIndex);

  let currentListKey: string | undefined;

  for (let i = 0; i < yamlLines.length; i += 1) {
    const line = yamlLines[i] ?? "";
    const trimmed = line.trim();

    if (trimmed.length === 0 || trimmed.startsWith("#")) {
      continue;
    }

    if (currentListKey !== undefined && /^\s+-\s+/.test(line)) {
      const itemRaw = trimmed.slice(1).trim();
      const parsedItem = parseYamlScalar(itemRaw);
      if (!parsedItem.ok) {
        diagnostics.push({
          category: "structural_error",
          code: "MALFORMED_FRONTMATTER",
          message: `Malformed YAML list item on line ${i + 2}: ${parsedItem.reason}`,
          field: currentListKey,
          ...(notePath !== undefined ? { path: notePath } : {}),
        });
        continue;
      }
      const existing = properties[currentListKey];
      if (Array.isArray(existing)) {
        existing.push(parsedItem.value);
      } else {
        properties[currentListKey] = [parsedItem.value];
      }
      continue;
    }

    currentListKey = undefined;

    if (/^\s+/.test(line)) {
      diagnostics.push({
        category: "structural_error",
        code: "MALFORMED_FRONTMATTER",
        message: `Unsupported indented YAML construct on line ${i + 2}`,
        ...(notePath !== undefined ? { path: notePath } : {}),
      });
      continue;
    }

    const colonIndex = line.indexOf(":");
    if (colonIndex <= 0) {
      diagnostics.push({
        category: "structural_error",
        code: "MALFORMED_FRONTMATTER",
        message: `Invalid YAML entry without key-value separator on line ${i + 2}`,
        ...(notePath !== undefined ? { path: notePath } : {}),
      });
      continue;
    }

    const rawKey = line.slice(0, colonIndex).trim();
    const rawValue = line.slice(colonIndex + 1);
    const key = normalizeUnicodeNfc(rawKey);

    if (rawValue.trim().length === 0) {
      properties[key] = null;
      currentListKey = key;
      continue;
    }

    const parsed = parseYamlScalar(rawValue);
    if (!parsed.ok) {
      diagnostics.push({
        category: "structural_error",
        code: "MALFORMED_FRONTMATTER",
        message: `Invalid YAML value for "${key}" on line ${i + 2}: ${parsed.reason}`,
        field: key,
        ...(notePath !== undefined ? { path: notePath } : {}),
      });
      continue;
    }

    properties[key] = parsed.value;
  }

  return {
    ok: diagnostics.length === 0,
    hasFrontmatter: true,
    properties,
    diagnostics,
  };
}

export function extractFrontmatter(
  rawFile: RawVaultFile,
  notePath: VaultPath,
): ParsedFrontmatterResult {
  if (rawFile.frontmatter !== undefined) {
    const normalized: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(rawFile.frontmatter)) {
      normalized[normalizeUnicodeNfc(key)] =
        typeof value === "string" ? normalizeUnicodeNfc(value) : value;
    }
    return {
      ok: true,
      hasFrontmatter: Object.keys(normalized).length > 0,
      properties: normalized,
      diagnostics: [],
    };
  }

  if (rawFile.rawContent !== undefined) {
    return parseMarkdownFrontmatter(rawFile.rawContent, notePath);
  }

  return {
    ok: true,
    hasFrontmatter: false,
    properties: {},
    diagnostics: [],
  };
}

export type FieldParseResult<T> =
  | { readonly status: "missing" }
  | { readonly status: "ok"; readonly value: T }
  | { readonly status: "invalid"; readonly message: string };

export function normalizeYamlDate(value: unknown): FieldParseResult<IsoDate> {
  if (value === undefined || value === null) {
    return { status: "missing" };
  }

  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      return { status: "invalid", message: "Date instance is invalid (NaN)" };
    }
    const year = String(value.getUTCFullYear()).padStart(4, "0");
    const month = String(value.getUTCMonth() + 1).padStart(2, "0");
    const day = String(value.getUTCDate()).padStart(2, "0");
    const formatted = `${year}-${month}-${day}`;
    const validated = IsoDateSchema.safeParse(formatted);
    return validated.success
      ? { status: "ok", value: validated.data }
      : { status: "invalid", message: `Invalid calendar date "${formatted}"` };
  }

  if (typeof value !== "string") {
    return {
      status: "invalid",
      message: `Expected ISO date string (YYYY-MM-DD) or Date, received ${typeof value}`,
    };
  }

  const trimmed = normalizeUnicodeNfc(value).trim();
  if (trimmed.length === 0) {
    return { status: "missing" };
  }

  const validated = IsoDateSchema.safeParse(trimmed);
  if (!validated.success) {
    return {
      status: "invalid",
      message: `Invalid or ambiguous date "${trimmed}"; expected strict YYYY-MM-DD`,
    };
  }

  return { status: "ok", value: validated.data };
}

export function normalizeYamlTime(value: unknown): FieldParseResult<Time24h> {
  if (value === undefined || value === null) {
    return { status: "missing" };
  }

  if (typeof value !== "string") {
    return {
      status: "invalid",
      message: `Expected time string (HH:mm), received ${typeof value}`,
    };
  }

  const trimmed = normalizeUnicodeNfc(value).trim();
  if (trimmed.length === 0) {
    return { status: "missing" };
  }

  const validated = Time24hSchema.safeParse(trimmed);
  if (!validated.success) {
    return {
      status: "invalid",
      message: `Invalid time "${trimmed}"; expected strict HH:mm (24h)`,
    };
  }

  return { status: "ok", value: validated.data };
}

export function normalizeYamlWeightPercent(
  value: unknown,
): FieldParseResult<number> {
  if (value === undefined || value === null) {
    return { status: "missing" };
  }

  let parsed: number | undefined;

  if (typeof value === "number") {
    parsed = value;
  } else if (typeof value === "string") {
    const trimmed = normalizeUnicodeNfc(value).trim();
    if (trimmed.length === 0) {
      return { status: "missing" };
    }
    const match = WEIGHT_STRING_REGEX.exec(trimmed);
    if (!match) {
      return {
        status: "invalid",
        message: `Invalid or ambiguous weight "${trimmed}"; expected numeric value or percentage in (0, 100]`,
      };
    }
    parsed = Number(match[1]);
  } else {
    return {
      status: "invalid",
      message: `Expected numeric or percentage weight, received ${typeof value}`,
    };
  }

  if (
    parsed === undefined ||
    !Number.isFinite(parsed) ||
    parsed <= 0 ||
    parsed > 100
  ) {
    return {
      status: "invalid",
      message: `Weight ${String(value)} is out of allowed range (0, 100]`,
    };
  }

  return { status: "ok", value: parsed };
}

export function normalizeYamlGrade(
  value: unknown,
): FieldParseResult<number | null> {
  if (value === undefined || value === null) {
    return { status: "ok", value: null };
  }

  let parsed: number | undefined;

  if (typeof value === "number") {
    parsed = value;
  } else if (typeof value === "string") {
    const trimmed = normalizeUnicodeNfc(value).trim();
    if (trimmed.length === 0) {
      return { status: "ok", value: null };
    }
    const match = GRADE_STRING_REGEX.exec(trimmed);
    if (!match) {
      return {
        status: "invalid",
        message: `Invalid or ambiguous grade "${trimmed}"; expected finite number in [0, 20]`,
      };
    }
    parsed = Number(match[1]);
  } else {
    return {
      status: "invalid",
      message: `Expected numeric grade or null, received ${typeof value}`,
    };
  }

  if (
    parsed === undefined ||
    !Number.isFinite(parsed) ||
    parsed < 0 ||
    parsed > 20
  ) {
    return {
      status: "invalid",
      message: `Grade ${String(value)} is outside valid 0–20 scale`,
    };
  }

  return { status: "ok", value: parsed };
}

export function normalizeYamlString(value: unknown): FieldParseResult<string> {
  if (value === undefined || value === null) {
    return { status: "missing" };
  }

  if (typeof value !== "string") {
    return {
      status: "invalid",
      message: `Expected string value, received ${typeof value}`,
    };
  }

  const trimmed = normalizeUnicodeNfc(value).trim();
  if (trimmed.length === 0) {
    return { status: "missing" };
  }

  return { status: "ok", value: trimmed };
}

export function normalizeYamlContentHash(
  value: unknown,
): FieldParseResult<ContentHash> {
  if (value === undefined || value === null) {
    return { status: "missing" };
  }

  if (typeof value !== "string") {
    return {
      status: "invalid",
      message: `Expected SHA-256 hex string, received ${typeof value}`,
    };
  }

  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return { status: "missing" };
  }

  const validated = ContentHashSchema.safeParse(trimmed);
  if (!validated.success) {
    return {
      status: "invalid",
      message: `Invalid contentHash "${trimmed}"; expected 64-character lowercase SHA-256 hex`,
    };
  }

  return { status: "ok", value: validated.data };
}

export function normalizeAssessmentWikilink(
  value: unknown,
  fallbackCourseFolder?: string,
): FieldParseResult<VaultPath> {
  if (value === undefined || value === null) {
    return { status: "missing" };
  }

  if (typeof value !== "string") {
    return {
      status: "invalid",
      message: `Expected wikilink or path string for avaliacao, received ${typeof value}`,
    };
  }

  const stripped = stripWikilinkWrapper(value);
  if (stripped.length === 0) {
    return { status: "missing" };
  }

  const withExt = stripped.toLowerCase().endsWith(".md")
    ? stripped
    : `${stripped}.md`;

  const candidate =
    !withExt.includes("/") &&
    !withExt.includes("\\") &&
    fallbackCourseFolder !== undefined
      ? `${fallbackCourseFolder}/${withExt}`
      : withExt;

  const normalized = normalizeVaultPath(candidate);
  if (!normalized.ok) {
    return {
      status: "invalid",
      message: normalized.diagnostic.message,
    };
  }

  return { status: "ok", value: normalized.path };
}
