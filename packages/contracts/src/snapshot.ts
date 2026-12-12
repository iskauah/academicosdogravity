import { z } from "zod";
import {
  BaseMessageSchema,
  MessageIdSchema,
  ProtocolVersionSchema,
  isValidCalendarDateString,
} from "./protocol.js";

const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const TIME_24H_REGEX = /^([01]\d|2[0-3]):[0-5]\d$/;
const SHA256_HEX_REGEX = /^[a-f0-9]{64}$/;

export const VaultPathSchema = z
  .string()
  .trim()
  .min(1, "VaultPath cannot be empty")
  .max(512, "VaultPath exceeds maximum length")
  .refine((value) => !value.includes("\\"), {
    message: "VaultPath must use POSIX '/' separators",
  })
  .refine((value) => !value.startsWith("/") && !value.endsWith("/"), {
    message: "VaultPath must be relative without leading or trailing '/'",
  })
  .refine((value) => !value.includes("\0"), {
    message: "VaultPath cannot contain null bytes",
  })
  .refine(
    (value) =>
      value.split("/").every((segment) => segment.length > 0 && segment !== "." && segment !== ".."),
    {
      message: "VaultPath cannot contain empty or traversal segments",
    },
  );

export const IsoDateSchema = z
  .string()
  .regex(ISO_DATE_REGEX, "Date must follow YYYY-MM-DD format")
  .refine(isValidCalendarDateString, {
    message: "Date must be a valid calendar date",
  });

export const Time24hSchema = z
  .string()
  .regex(TIME_24H_REGEX, "Time must follow HH:mm 24-hour format");

export const ContentHashSchema = z
  .string()
  .regex(SHA256_HEX_REGEX, "ContentHash must be a lowercase 64-character SHA-256 hex digest");

export const VaultIdSchema = z.string().trim().min(1).max(128);
export const CourseIdSchema = z.string().trim().min(1).max(128);

export const VaultMetadataSchema = z
  .object({
    vaultId: VaultIdSchema,
    vaultName: z.string().trim().min(1).max(128),
    obsidianVersion: ProtocolVersionSchema,
    pluginVersion: ProtocolVersionSchema,
    noteCount: z.number().int().nonnegative(),
  })
  .strict();

export const CourseSchema = z
  .object({
    id: CourseIdSchema,
    name: z.string().trim().min(1).max(128),
    folderPath: VaultPathSchema,
  })
  .strict();

export const AssessmentSchema = z
  .object({
    notePath: VaultPathSchema,
    title: z.string().trim().min(1).max(256),
    courseId: CourseIdSchema,
    dueDate: IsoDateSchema,
    weightPercent: z
      .number()
      .finite()
      .gt(0, "Assessment weightPercent must be greater than 0")
      .lte(100, "Assessment weightPercent must be less than or equal to 100"),
    grade: z.number().finite().min(0).max(20).nullable().optional(),
    contentHash: ContentHashSchema.optional(),
  })
  .strict();

export const StudySessionTypeSchema = z.enum([
  "aprendizagem",
  "revisão",
  "prática",
  "recuperação ativa",
]);

export const StudySessionLocationSchema = z.enum([
  "em aula",
  "estudo autónomo",
]);

export const StudySessionSchema = z
  .object({
    notePath: VaultPathSchema,
    title: z.string().trim().min(1).max(256),
    courseId: CourseIdSchema,
    sessionType: StudySessionTypeSchema,
    location: StudySessionLocationSchema,
    date: IsoDateSchema,
    time: Time24hSchema.optional(),
    topic: z.string().trim().min(1).max(256).optional(),
    assessmentPath: VaultPathSchema.optional(),
    nextAction: z.string().trim().min(1).max(500).optional(),
    contentHash: ContentHashSchema.optional(),
  })
  .strict();

export const NextActionSchema = z
  .object({
    courseId: CourseIdSchema,
    description: z.string().trim().min(1).max(500),
    sourceNotePath: VaultPathSchema,
    sessionDate: IsoDateSchema,
    sessionTime: Time24hSchema.optional(),
  })
  .strict();

export const VaultSnapshotSchema = BaseMessageSchema.extend({
  type: z.literal("vault.snapshot"),
  snapshotId: MessageIdSchema,
  sequence: z.number().int().nonnegative(),
  vault: VaultMetadataSchema,
  courses: z.array(CourseSchema),
  assessments: z.array(AssessmentSchema),
  studySessions: z.array(StudySessionSchema),
  nextActions: z.array(NextActionSchema),
}).strict();

export type VaultPath = z.infer<typeof VaultPathSchema>;
export type IsoDate = z.infer<typeof IsoDateSchema>;
export type Time24h = z.infer<typeof Time24hSchema>;
export type ContentHash = z.infer<typeof ContentHashSchema>;
export type VaultId = z.infer<typeof VaultIdSchema>;
export type CourseId = z.infer<typeof CourseIdSchema>;
export type VaultMetadata = z.infer<typeof VaultMetadataSchema>;
export type Course = z.infer<typeof CourseSchema>;
export type Assessment = z.infer<typeof AssessmentSchema>;
export type StudySessionType = z.infer<typeof StudySessionTypeSchema>;
export type StudySessionLocation = z.infer<typeof StudySessionLocationSchema>;
export type StudySession = z.infer<typeof StudySessionSchema>;
export type NextAction = z.infer<typeof NextActionSchema>;
export type VaultSnapshot = z.infer<typeof VaultSnapshotSchema>;
