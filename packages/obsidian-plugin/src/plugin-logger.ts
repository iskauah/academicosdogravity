export type PluginLogLevel = "info" | "warn" | "error";

export interface PluginLogEntry {
  readonly level: PluginLogLevel;
  readonly event: string;
  readonly message: string;
  readonly timestamp: string;
  readonly context?: Readonly<Record<string, unknown>>;
}

export interface PluginLogSink {
  write(entry: PluginLogEntry): void;
}

const SENSITIVE_KEY_PATTERN =
  /token|authorization|secret|password|cookie|apikey|privatekey/i;

function sanitizeString(value: string, secrets: ReadonlySet<string>): string {
  let out = value;
  for (const secret of secrets) {
    if (secret.length > 0) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  return out;
}

function sanitizeValue(value: unknown, secrets: ReadonlySet<string>): unknown {
  if (typeof value === "string") {
    return sanitizeString(value, secrets);
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(item, secrets));
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (SENSITIVE_KEY_PATTERN.test(key)) {
        out[key] = "[REDACTED]";
      } else {
        out[key] = sanitizeValue(entry, secrets);
      }
    }
    return out;
  }
  return value;
}

const MAX_RETAINED_LOGS = 200;

export class PluginLogger {
  readonly #secrets = new Set<string>();
  readonly #entries: PluginLogEntry[] = [];
  readonly #sink: PluginLogSink | undefined;
  readonly #now: () => number;

  constructor(
    options?: {
      readonly sink?: PluginLogSink;
      readonly now?: () => number;
    },
  ) {
    this.#sink = options?.sink;
    this.#now = options?.now ?? (() => Date.now());
  }

  registerSecret(secret: string): void {
    const trimmed = secret.trim();
    if (trimmed.length > 0) {
      this.#secrets.add(trimmed);
    }
  }

  clearSecrets(): void {
    this.#secrets.clear();
  }

  getEntries(): readonly PluginLogEntry[] {
    return [...this.#entries];
  }

  log(
    level: PluginLogLevel,
    event: string,
    message: string,
    context?: Readonly<Record<string, unknown>>,
  ): void {
    const entry: PluginLogEntry = {
      level,
      event,
      message: sanitizeString(message, this.#secrets),
      timestamp: new Date(this.#now()).toISOString(),
      ...(context !== undefined
        ? {
            context: sanitizeValue(
              context,
              this.#secrets,
            ) as Readonly<Record<string, unknown>>,
          }
        : {}),
    };

    this.#entries.push(entry);
    if (this.#entries.length > MAX_RETAINED_LOGS) {
      this.#entries.splice(0, this.#entries.length - MAX_RETAINED_LOGS);
    }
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
