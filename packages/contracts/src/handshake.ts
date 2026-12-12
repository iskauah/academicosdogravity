import { z } from "zod";
import { ProtocolErrorSchema } from "./error.js";
import {
  BaseMessageSchema,
  ClientKindSchema,
  MessageIdSchema,
  OperationIdSchema,
  PROTOCOL_VERSION,
  ProtocolVersionSchema,
  SUPPORTED_PROTOCOL_VERSIONS,
  SupportedProtocolVersionSchema,
  TimestampSchema,
  isProtocolVersionCompatible,
  type ProtocolVersion,
  type SupportedProtocolVersion,
} from "./protocol.js";

export const ProtocolCapabilitySchema = z.enum([
  "vault.snapshot.read",
  "vault.events.stream",
  "bridge.status.read",
]);

const HandshakeClientFields = {
  type: z.literal("handshake.request"),
  clientKind: ClientKindSchema,
  clientVersion: ProtocolVersionSchema,
  capabilities: z.array(ProtocolCapabilitySchema).max(16),
};

export const HandshakeRequestSchema = BaseMessageSchema.extend(
  HandshakeClientFields,
).strict();

export const HandshakeNegotiationEnvelopeSchema = z
  .object({
    protocolVersion: ProtocolVersionSchema,
    messageId: MessageIdSchema,
    operationId: OperationIdSchema.optional(),
    timestamp: TimestampSchema,
    ...HandshakeClientFields,
  })
  .strict();

export const HandshakeAcceptedResponseSchema = BaseMessageSchema.extend({
  type: z.literal("handshake.response"),
  status: z.literal("accepted"),
  negotiatedProtocolVersion: SupportedProtocolVersionSchema,
  serverKind: z.literal("local-bridge"),
  serverVersion: ProtocolVersionSchema,
  capabilities: z.array(ProtocolCapabilitySchema).max(16),
}).strict();

export const HandshakeRejectedResponseSchema = BaseMessageSchema.extend({
  type: z.literal("handshake.response"),
  status: z.literal("rejected"),
  supportedProtocolVersions: z.array(SupportedProtocolVersionSchema).min(1),
  error: ProtocolErrorSchema,
}).strict();

export const HandshakeResponseSchema = z.discriminatedUnion("status", [
  HandshakeAcceptedResponseSchema,
  HandshakeRejectedResponseSchema,
]);

export type ProtocolCapability = z.infer<typeof ProtocolCapabilitySchema>;
export type HandshakeRequest = z.infer<typeof HandshakeRequestSchema>;
export type HandshakeNegotiationEnvelope = z.infer<
  typeof HandshakeNegotiationEnvelopeSchema
>;
export type HandshakeAcceptedResponse = z.infer<
  typeof HandshakeAcceptedResponseSchema
>;
export type HandshakeRejectedResponse = z.infer<
  typeof HandshakeRejectedResponseSchema
>;
export type HandshakeResponse = z.infer<typeof HandshakeResponseSchema>;

export type HandshakeCompatibilityCheck =
  | {
      readonly compatible: true;
      readonly request: HandshakeRequest;
    }
  | {
      readonly compatible: false;
      readonly reason: "incompatible_version";
      readonly requestedVersion: ProtocolVersion;
      readonly supportedVersions: readonly SupportedProtocolVersion[];
    }
  | {
      readonly compatible: false;
      readonly reason: "invalid_message";
      readonly supportedVersions: readonly SupportedProtocolVersion[];
    };

export function evaluateHandshakeRequest(
  input: unknown,
): HandshakeCompatibilityCheck {
  const envelopeResult = HandshakeNegotiationEnvelopeSchema.safeParse(input);
  if (!envelopeResult.success) {
    return {
      compatible: false,
      reason: "invalid_message",
      supportedVersions: SUPPORTED_PROTOCOL_VERSIONS,
    };
  }

  const envelope = envelopeResult.data;
  if (!isProtocolVersionCompatible(envelope.protocolVersion)) {
    return {
      compatible: false,
      reason: "incompatible_version",
      requestedVersion: envelope.protocolVersion,
      supportedVersions: SUPPORTED_PROTOCOL_VERSIONS,
    };
  }

  return {
    compatible: true,
    request: {
      ...envelope,
      protocolVersion: PROTOCOL_VERSION,
    },
  };
}
