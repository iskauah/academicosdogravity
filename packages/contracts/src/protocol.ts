import { z } from "zod";

const SEMVER_REGEX = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const ISO_DATE_PREFIX_REGEX = /^(\d{4})-(\d{2})-(\d{2})/;

export function isValidCalendarDateString(datePart: string): boolean {
  const match = ISO_DATE_PREFIX_REGEX.exec(datePart);
  if (!match) {
    return false;
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);

  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }

  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

export const PROTOCOL_VERSION = "1.0.0" as const;
export const CONTRACT_SCHEMA_VERSION = 1 as const;
export const SUPPORTED_PROTOCOL_VERSIONS = [PROTOCOL_VERSION] as const;

export const ProtocolVersionSchema = z
  .string()
  .regex(
    SEMVER_REGEX,
    "Protocol version must follow strict SemVer (MAJOR.MINOR.PATCH)",
  );

export const SupportedProtocolVersionSchema = z.literal(PROTOCOL_VERSION);

export const MessageIdSchema = z
  .string()
  .uuid("MessageId must be a valid UUID");

export const OperationIdSchema = z
  .string()
  .uuid("OperationId must be a valid UUID");

export const TimestampSchema = z
  .string()
  .datetime({
    offset: true,
    message: "Timestamp must be a valid ISO-8601 date-time with timezone",
  })
  .refine((value) => isValidCalendarDateString(value.slice(0, 10)), {
    message: "Timestamp must contain a valid calendar date",
  })
  .refine((value) => !Number.isNaN(Date.parse(value)), {
    message: "Timestamp must represent a valid instant",
  });

export const ClientKindSchema = z.enum([
  "obsidian-plugin",
  "local-bridge",
  "desktop-app",
  "web-app",
]);

export const BaseMessageSchema = z
  .object({
    protocolVersion: SupportedProtocolVersionSchema,
    messageId: MessageIdSchema,
    operationId: OperationIdSchema.optional(),
    timestamp: TimestampSchema,
  })
  .strict();

export type ProtocolVersion = z.infer<typeof ProtocolVersionSchema>;
export type SupportedProtocolVersion = z.infer<
  typeof SupportedProtocolVersionSchema
>;
export type MessageId = z.infer<typeof MessageIdSchema>;
export type OperationId = z.infer<typeof OperationIdSchema>;
export type Timestamp = z.infer<typeof TimestampSchema>;
export type ClientKind = z.infer<typeof ClientKindSchema>;
export type BaseMessage = z.infer<typeof BaseMessageSchema>;

export function isProtocolVersionCompatible(
  candidate: ProtocolVersion,
  supportedVersions: readonly SupportedProtocolVersion[] = SUPPORTED_PROTOCOL_VERSIONS,
): candidate is SupportedProtocolVersion {
  return supportedVersions.some((supported) => supported === candidate);
}
