import {
  ProtocolErrorSchema,
  type ErrorCode,
  type ErrorDetails,
  type MessageId,
  type ProtocolError,
} from "@academic-os/contracts";

export function createProtocolError(
  code: ErrorCode,
  message: string,
  options?: {
    readonly requestId?: MessageId;
    readonly details?: ErrorDetails;
  },
): ProtocolError {
  const safeMessage =
    message.trim().length > 0 ? message.trim().slice(0, 500) : "Request failed";

  const candidate = {
    code,
    message: safeMessage,
    ...(options?.requestId !== undefined
      ? { requestId: options.requestId }
      : {}),
    ...(options?.details !== undefined ? { details: options.details } : {}),
  };

  const parsed = ProtocolErrorSchema.safeParse(candidate);
  if (parsed.success) {
    return parsed.data;
  }

  // Fallback guarantees no unsafe detail keys or malformed structure ever escape.
  return ProtocolErrorSchema.parse({
    code,
    message: safeMessage,
    ...(options?.requestId !== undefined
      ? { requestId: options.requestId }
      : {}),
  });
}
