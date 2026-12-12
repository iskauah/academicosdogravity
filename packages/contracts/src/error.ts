import { z } from "zod";
import { MessageIdSchema } from "./protocol.js";

const FORBIDDEN_ERROR_DETAIL_KEYS = new Set([
  "stack",
  "stacktrace",
  "token",
  "accesstoken",
  "refreshtoken",
  "authorization",
  "password",
  "secret",
  "apikey",
  "cookie",
  "privatekey",
]);

export const ErrorCodeSchema = z.enum([
  "PROTOCOL_VERSION_INCOMPATIBLE",
  "INVALID_MESSAGE",
  "UNAUTHORIZED",
  "FORBIDDEN_ORIGIN",
  "VAULT_NOT_CONNECTED",
  "RESOURCE_NOT_FOUND",
  "CONFLICT_VERSION_MISMATCH",
  "INTERNAL_ERROR",
]);

const ErrorDetailScalarSchema = z.union([
  z.string().max(500),
  z.number().finite(),
  z.boolean(),
  z.null(),
]);

export const ErrorDetailsSchema = z
  .record(
    z.string().trim().min(1).max(64),
    z.union([
      ErrorDetailScalarSchema,
      z.array(ErrorDetailScalarSchema).max(50),
    ]),
  )
  .superRefine((details, ctx) => {
    for (const key of Object.keys(details)) {
      if (FORBIDDEN_ERROR_DETAIL_KEYS.has(key.toLowerCase())) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [key],
          message: `Sensitive or internal detail key "${key}" is not allowed in public protocol errors`,
        });
      }
    }
  });

export const ProtocolErrorSchema = z
  .object({
    code: ErrorCodeSchema,
    message: z.string().trim().min(1).max(500),
    requestId: MessageIdSchema.optional(),
    details: ErrorDetailsSchema.optional(),
  })
  .strict();

export type ErrorCode = z.infer<typeof ErrorCodeSchema>;
export type ErrorDetails = z.infer<typeof ErrorDetailsSchema>;
export type ProtocolError = z.infer<typeof ProtocolErrorSchema>;
