import { z } from "zod";
import {
  BaseMessageSchema,
  MessageIdSchema,
  TimestampSchema,
} from "./protocol.js";
import {
  ContentHashSchema,
  CourseIdSchema,
  VaultIdSchema,
  VaultPathSchema,
} from "./snapshot.js";

const FrontmatterScalarSchema = z.union([
  z.string(),
  z.number().finite(),
  z.boolean(),
  z.null(),
]);

export const FrontmatterValueSchema = z.union([
  FrontmatterScalarSchema,
  z.array(FrontmatterScalarSchema),
]);

export const FrontmatterRecordSchema = z.record(
  z.string().trim().min(1).max(128),
  FrontmatterValueSchema,
);

export const NoteUpsertedSchema = BaseMessageSchema.extend({
  type: z.literal("note.upserted"),
  vaultId: VaultIdSchema,
  sequence: z.number().int().nonnegative(),
  notePath: VaultPathSchema,
  title: z.string().trim().min(1).max(256),
  courseId: CourseIdSchema.optional(),
  contentHash: ContentHashSchema,
  modifiedAt: TimestampSchema,
  frontmatter: FrontmatterRecordSchema,
  tags: z.array(z.string().trim().min(1).max(128)),
}).strict();

export const NoteDeletedSchema = BaseMessageSchema.extend({
  type: z.literal("note.deleted"),
  vaultId: VaultIdSchema,
  sequence: z.number().int().nonnegative(),
  notePath: VaultPathSchema,
  previousContentHash: ContentHashSchema.optional(),
}).strict();

const NoteRenamedBaseSchema = BaseMessageSchema.extend({
  type: z.literal("note.renamed"),
  vaultId: VaultIdSchema,
  sequence: z.number().int().nonnegative(),
  oldPath: VaultPathSchema,
  newPath: VaultPathSchema,
  contentHash: ContentHashSchema.optional(),
}).strict();

export const NoteRenamedSchema = NoteRenamedBaseSchema.superRefine(
  (event, ctx) => {
    if (event.oldPath === event.newPath) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["newPath"],
        message: "NoteRenamed newPath must differ from oldPath",
      });
    }
  },
);

export const BridgeStateSchema = z.enum([
  "starting",
  "ready",
  "degraded",
  "disconnected",
  "stopping",
]);

export const BridgeStatusSchema = BaseMessageSchema.extend({
  type: z.literal("bridge.status"),
  state: BridgeStateSchema,
  pluginConnected: z.boolean(),
  activeVaultId: VaultIdSchema.nullable(),
  lastSnapshotId: MessageIdSchema.nullable(),
  lastSequence: z.number().int().nonnegative().nullable(),
  uptimeMs: z.number().int().nonnegative(),
}).strict();

export const IncrementalEventSchema = z
  .discriminatedUnion("type", [
    NoteUpsertedSchema,
    NoteDeletedSchema,
    NoteRenamedBaseSchema,
    BridgeStatusSchema,
  ])
  .superRefine((event, ctx) => {
    if (event.type === "note.renamed" && event.oldPath === event.newPath) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["newPath"],
        message: "NoteRenamed newPath must differ from oldPath",
      });
    }
  });

export type FrontmatterValue = z.infer<typeof FrontmatterValueSchema>;
export type FrontmatterRecord = z.infer<typeof FrontmatterRecordSchema>;
export type NoteUpserted = z.infer<typeof NoteUpsertedSchema>;
export type NoteDeleted = z.infer<typeof NoteDeletedSchema>;
export type NoteRenamed = z.infer<typeof NoteRenamedSchema>;
export type BridgeState = z.infer<typeof BridgeStateSchema>;
export type BridgeStatus = z.infer<typeof BridgeStatusSchema>;
export type IncrementalEvent = z.infer<typeof IncrementalEventSchema>;
