export { CONTRACT_SCHEMA_VERSION } from "@academic-os/contracts";

export type {
  AssessmentStatus,
  CourseWeightStatus,
  CourseWeightSummary,
  DomainDiagnostic,
  DomainDiagnosticCategory,
  DomainDiagnosticCode,
  MappedAssessment,
  RawVaultFile,
  SnapshotBuildContext,
  SnapshotBuildResult,
} from "./types.js";

export {
  compareStringsDeterministic,
  getBasename,
  getBasenameWithoutMd,
  getPathSegments,
  isMarkdownFilePath,
  normalizeUnicodeNfc,
  normalizeVaultPath,
  type PathNormalizationResult,
} from "./path-normalizer.js";

export {
  DOCUMENTED_COURSES,
  createCourseCatalog,
  mapCoursesFromFolders,
  normalizeCourseKey,
  resolveDocumentedCourseId,
  stripWikilinkWrapper,
  type CourseCatalog,
  type CourseMappingResult,
  type DocumentedCourseId,
} from "./course-mapper.js";

export {
  scanVaultFiles,
  type ScannedNote,
  type VaultScanResult,
} from "./vault-scanner.js";

export {
  extractFrontmatter,
  normalizeAssessmentWikilink,
  normalizeYamlContentHash,
  normalizeYamlDate,
  normalizeYamlGrade,
  normalizeYamlString,
  normalizeYamlTime,
  normalizeYamlWeightPercent,
  parseMarkdownFrontmatter,
  type FieldParseResult,
  type ParsedFrontmatterResult,
} from "./frontmatter-parser.js";

export {
  analyzeCourseWeights,
  determineAssessmentStatus,
  isAssessmentCandidate,
  mapAssessmentNote,
  type AssessmentMappingOutcome,
  type CourseWeightAnalysisResult,
} from "./assessment-mapper.js";

export {
  isStudySessionCandidate,
  mapStudySessionNote,
  type StudySessionMappingOutcome,
} from "./study-session-mapper.js";

export {
  mapNextActions,
  type NextActionMappingResult,
} from "./next-action-mapper.js";

export { buildVaultSnapshot } from "./snapshot-builder.js";
