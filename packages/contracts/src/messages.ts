import { z } from "zod";
import { IncrementalEventSchema } from "./events.js";
import {
  HandshakeRequestSchema,
  HandshakeResponseSchema,
} from "./handshake.js";
import { VaultSnapshotSchema } from "./snapshot.js";

export const ProtocolMessageSchema = z.union([
  HandshakeRequestSchema,
  HandshakeResponseSchema,
  VaultSnapshotSchema,
  IncrementalEventSchema,
]);

export type ProtocolMessage = z.infer<typeof ProtocolMessageSchema>;

export function parseProtocolMessage(input: unknown): ProtocolMessage {
  return ProtocolMessageSchema.parse(input);
}

export function safeParseProtocolMessage(input: unknown) {
  return ProtocolMessageSchema.safeParse(input);
}
