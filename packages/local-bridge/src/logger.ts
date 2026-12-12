import type {
  BridgeLogEntry,
  BridgeLogLevel,
  BridgeLogSink,
} from "./types.js";

const SENSITIVE_KEY_PATTERN =
  /token|authorization|secret|password|cookie|apikey|privatekey/i;

function sanitizeString(
  value: string,
  secretTokens: readonly string[],
): string {
  let sanitized = value;
  for (const secret of secretTokens) {
    if (secret.length > 0) {
      sanitized = sanitized.split(secret).join("[REDACTED]");
    }
  }
  return sanitized;
}

function sanitizeValue(
  value: unknown,
  secretTokens: readonly string[],
): unknown {
  if (typeof value === "string") {
    return sanitizeString(value, secretTokens);
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(item, secretTokens));
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (SENSITIVE_KEY_PATTERN.test(key)) {
        out[key] = "[REDACTED]";
      } else {
        out[key] = sanitizeValue(entry, secretTokens);
      }
    }
    return out;
  }
  return value;
}

export class BridgeLogger {
  readonly #secretTokens: readonly string[];
  readonly #sink: BridgeLogSink | undefined;
  readonly #now: () => number;

  constructor(
    secretTokens: string | readonly string[],
    sink?: BridgeLogSink,
    now: () => number = () => Date.now(),
  ) {
    this.#secretTokens = Array.isArray(secretTokens)
      ? [...secretTokens]
      : [secretTokens];
    this.#sink = sink;
    this.#now = now;
  }

  log(
    level: BridgeLogLevel,
    event: string,
    message: string,
    context?: Readonly<Record<string, unknown>>,
  ): void {
    const entry: BridgeLogEntry = {
      level,
      event,
      message: sanitizeString(message, this.#secretTokens),
      timestamp: new Date(this.#now()).toISOString(),
      ...(context !== undefined
        ? {
            context: sanitizeValue(
              context,
              this.#secretTokens,
            ) as Readonly<Record<string, unknown>>,
          }
        : {}),
    };

    this.#sink?.write(entry);
  }

  info(
    event: string,
    message: string,
    context?: Readonly<Record<string, unknown>>,
  ): void {
    this.log("info", event, message, context);
  }

  warn(
    event: string,
    message: string,
    context?: Readonly<Record<string, unknown>>,
  ): void {
    this.log("warn", event, message, context);
  }

  error(
    event: string,
    message: string,
    context?: Readonly<Record<string, unknown>>,
  ): void {
    this.log("error", event, message, context);
  }
}
