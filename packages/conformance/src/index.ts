/** The conformance pack: `contracts/` as checks a machine runs. */

export {
  ERROR_STATUS,
  KERNEL_ALGORITHMS,
  LIFETIME_CEILING_SECONDS,
  AuditAnchorSchema,
  AuditEnvelopeSchema,
  AuditRowSchema,
  AuthzContextSchema,
  AutomaticGrantSchema,
  DeniedReasonSchema,
  ErrorCodeSchema,
  InvokedBySchema,
  KernelJwtClaimsSchema,
  PrincipalTypeSchema,
  ProblemDetailsSchema,
  ProblemIssueSchema,
  StandardErrorCode,
  lifetimeWithinCeiling,
  AUDIT_CAPS,
} from "./schemas/index.js";

export {
  BUILD_HEADER,
  CLIENT_COMPAT_HEADER,
  CLIENT_OUTDATED,
  COMPAT_HEADER,
  checkBuildHeaders,
} from "./build-headers.js";
export type {
  BuildHeaderFinding,
  BuildHeaderFindingKind,
  BuildHeaderVerdict,
  RestAnswer,
} from "./build-headers.js";

export { auditBaseRegistryDelta, readBaseSnapshot } from "./base-snapshot.js";
export type {
  BaseRegistryDeltaArgs,
  BaseRegistryDeltaVerdict,
  BaseSnapshot,
  BaseSnapshotAbsence,
  BaseSnapshotArgs,
} from "./base-snapshot.js";

export { compareSnapshot, stableStringify } from "./snapshot.js";
export type { SnapshotDiff } from "./snapshot.js";

export {
  ApprovalMarkerSchema,
  BREAKING_KINDS,
  DELTA_KINDS,
  REACH_KINDS,
  UNCOMPARED_KEYWORDS,
  auditRegistryDelta,
  auditRegistryDeltaReach,
  checkCompatibilityLevel,
  classifyBreakingDelta,
  classifyRegistryDelta,
  classifyRegistryReach,
  deltaDigest,
  diffSchemas,
  markerFor,
  markerMatches,
  walkSchemas,
} from "./registry-delta/index.js";
export type {
  ApprovalMarker,
  BreakingDelta,
  BreakingDeltaKind,
  CompatibilityInput,
  CompatibilityVerdict,
  DeltaFinding,
  DeltaIdentity,
  DeltaKind,
  ReachKind,
  RegistryDeltaInput,
  RegistryDeltaVerdict,
  RegistryReachFinding,
  RegistryReachVerdict,
  SchemaChange,
  SchemaChangeKind,
  SchemaMove,
  SchemaMoveDirection,
  SchemaStep,
} from "./registry-delta/index.js";

export {
  DEFAULT_HORIZON_DAYS,
  OPT_OUT_FIELDS,
  OptOutSchema,
  checkAttestations,
  registryEntries,
} from "./attestations.js";
export type {
  AttestationFinding,
  AttestationFindingKind,
  AttestationOptions,
  AttestationVerdict,
  OptOut,
} from "./attestations.js";

export {
  checkPipelineOrder,
  parsePipelineSteps,
  parsePlatformSplit,
} from "./pipeline-order.js";
export type {
  ObservedStep,
  OrderFinding,
  OrderFindingKind,
  OrderInput,
  OrderVerdict,
  ParseOptions,
  PipelineStep,
  PlatformSplit,
} from "./pipeline-order.js";

export { readWarnFirst } from "./warn-first.js";
export type { WarnFirst } from "./warn-first.js";
export { checkSeverityFloor, compareVersions, severityOf, warnFirstExempt, warnFirstIds } from "./severity.js";
export type {
  Severity,
  SeverityFinding,
  SeverityFindingKind,
  SeverityFloorInput,
  SeverityVerdict,
  WarnFirstExempt,
  WarnFirstManifest,
} from "./severity.js";

export {
  BOUNDARY_ENFORCES,
  BOUNDARY_RULE_NAMES,
  DEFAULT_LAYER_PATHS,
  boundaryRules,
  layerBoundaries,
} from "./boundaries/index.js";
export type {
  BoundaryConfig,
  BoundaryPathCondition,
  BoundaryRule,
  LayerPaths,
} from "./boundaries/index.js";

export { TOKEN_COLUMNS, checkMigrations, notSqlMigration, stripSql } from "./migrations.js";
export type {
  ClauseOptOut,
  MigrationFinding,
  MigrationFindingKind,
  MigrationOptions,
  MigrationSource,
  MigrationVerdict,
} from "./migrations.js";

export { GRANT_SUFFICIENCY_RULE, SKIPPED_FORMS, UNREAD_FORMS, checkGrantSufficiency } from "./grant-sufficiency.js";
export type {
  GrantSufficiencyFinding,
  GrantSufficiencyFindingKind,
  GrantSufficiencyInput,
  GrantSufficiencySource,
  GrantSufficiencyVerdict,
  SkippedForm,
} from "./grant-sufficiency.js";
export { checkRoleSplitReach } from "./role-split-reach.js";
export type { RoleSplitReachFinding, RoleSplitReachFindingKind, RoleSplitReachVerdict } from "./role-split-reach.js";
export { checkRowLevelSecurityReach } from "./row-level-security-reach.js";
export type {
  RowLevelSecurityReachFinding,
  RowLevelSecurityReachFindingKind,
  RowLevelSecurityReachInput,
  RowLevelSecurityReachVerdict,
} from "./row-level-security-reach.js";
export { ROLE_SPLIT_FILE, checkRoleSplit, readSql, registryDomains } from "./role-split.js";
export type {
  RoleSplitFinding,
  RoleSplitFindingKind,
  RoleSplitInput,
  RoleSplitVerdict,
  SqlModel,
} from "./role-split.js";

export { checkRowLevelSecurity, visibilityResources } from "./row-level-security.js";
export type {
  RowLevelSecurityFinding,
  RowLevelSecurityFindingKind,
  RowLevelSecurityInput,
  RowLevelSecurityVerdict,
} from "./row-level-security.js";

export { DEFAULT_OVERSIZE, FREE_FORM_FIELDS, baselineEnvelope, checkAuditCaps } from "./audit-caps.js";
export { addendumGrants, checkAutomaticGrantAddenda } from "./automatic-grants.js";
export type { AddendumGrant, AutomaticGrantAddendaInput, AutomaticGrantAddendaResult } from "./automatic-grants.js";
export type {
  AuditCapFinding,
  AuditCapOptions,
  AuditCapVerdict,
  FreeFormField,
} from "./audit-caps.js";

export {
  AGENT_AUTHORITY_SCENARIOS,
  AGENT_UNREACHABLE_RESOURCE_TYPES,
  checkAgentAuthority,
  checkAgentReadSet,
  checkNotAgentReachable,
} from "./agent-authority.js";
export type {
  AgentAuthorityFinding,
  AgentAuthorityObservation,
  AgentAuthorityProbe,
  AgentAuthoritySubject,
  AgentAuthorityVerdict,
  AgentIntrospection,
  AgentReadSetFinding,
  AgentReadSetVerdict,
  AgentReachFinding,
  AgentReachRow,
  AgentReachVerdict,
} from "./agent-authority.js";

// The contacts domain's declaration checks (`CNT-02`, `CNT-04`, `CNT-10`) and its one send (`CNT-06`).
export { CONSENT_CAPABILITY_NAME, checkConsentNotAgentReachable, checkContactKindsListed, checkDisclosureLabel } from "./contact-checks.js";
export type {
  ContactAgentDefinition,
  ContactCheckFinding,
  ContactCheckVerdict,
  ContactKindView,
  ContactSnapshotRow,
} from "./contact-checks.js";
// The money declaration check (`CAP-34`, `SEC-34`).
export { checkMoneyMovement } from "./money-movement.js";
export type { MoneyCheckFinding, MoneyCheckVerdict, MoneyMovementView, MoneySnapshotRow } from "./money-movement.js";
export { CONTACT_SEND_MODULES, DISPATCH_MODULES, checkContactDispatchPath, checkDispatchReach } from "./source-reach.js";
export type { ContactDispatchPathOptions, DispatchReachFinding, DispatchReachOptions, DispatchReachVerdict } from "./source-reach.js";

export { AUDIT_DRAIN_DEFAULTS, checkAuditDrain, workspacePackages } from "./audit-drain.js";
export type { AuditDrainFinding, AuditDrainOptions, AuditDrainVerdict, WorkspaceSource } from "./audit-drain.js";

export { AUTH_FAILURE_EVENTS, checkMustLogTests } from "./must-log.js";
export type { MustLogFinding, MustLogOptions, MustLogVerdict } from "./must-log.js";

export { checkVisibilityOption } from "./visibility-option.js";
export type {
  VisibilityOptionFinding,
  VisibilityOptionInput,
  VisibilityOptionVerdict,
} from "./visibility-option.js";

export {
  CORE_NON_CAPABILITY_PATHS,
  HAND_MOUNT_RULE,
  checkUnauthenticatedRoutes,
  nonCapabilityPaths,
  nonCapabilityRows,
} from "./non-capability-paths.js";
export type {
  NonCapabilityPath,
  UnauthenticatedRoutesFinding,
  UnauthenticatedRoutesInput,
  UnauthenticatedRoutesVerdict,
} from "./non-capability-paths.js";

export { checkSurfaceRecord, SURFACE_RECORD_CLOSE, SURFACE_RECORD_OPEN, writeSurfaceRecord } from "./surface-record.js";
export type {
  SurfaceOmissionRecord,
  SurfaceRecordFinding,
  SurfaceRecordInput,
  SurfaceRecordVerdict,
} from "./surface-record.js";

export { checkToolNames, toolNameFindings, toolPrefixOf } from "./tool-names.js";
export type { ToolNameInput, ToolNamesFinding, ToolNamesOptions, ToolNamesVerdict } from "./tool-names.js";

export { DEFAULT_CACHE_MARKER, cacheBreakpointFindings, prefixDeterminismFindings } from "./prompt-prefix.js";
export type {
  CacheBreakpointOptions,
  PrefixDeterminismOptions,
  PrefixRun,
  PromptPrefixFinding,
  PromptPrefixFindingKind,
  PromptRequest,
} from "./prompt-prefix.js";

export {
  addedLines,
  changedSources,
  checkLintConfig,
  checkSuppressions,
  isLintConfig,
  isSourceFile,
} from "./bypass.js";
export type {
  BypassFinding,
  BypassGuard,
  BypassVerdict,
  ChangedConfig,
  ChangedSource,
} from "./bypass.js";

export {
  AUTO_CONFIRM_FLAGS,
  DEFAULT_DESTRUCTIVE_WRAPPERS,
  DESTRUCTIVE_CONFIRM_FLAGS,
  checkAgentBaseline,
  checkAutoConfirm,
  checkDestructiveScripts,
  checkSupplyChainConfig,
  checkMigrationsAppendOnly,
  isHarnessSettings,
  isMigrationFile,
  isMigrationsPath,
  isWorkflowGuardPath,
} from "./workflow-guards.js";
export type {
  AgentBaselineOptions,
  AppendOnlyInput,
  AutoConfirmOptions,
  DestructiveScriptOptions,
  GuardFinding,
  GuardVerdict,
  SupplyChainOptions,
  MigrationChange,
  TreeFile,
  WorkflowGuard,
} from "./workflow-guards.js";

export {
  APP_DATABASE_PATTERN,
  APP_DECLARATION_FILE,
  APP_DECLARATION_JSON_SCHEMA,
  APP_NAME_MAX_LENGTH,
  APP_NAME_PATTERN,
  APP_ORIGIN_PATTERN,
  AppDeclarationError,
  AppDeclarationSchema,
  checkAppDeclarations,
  checkAppsDeclared,
  checkSharedFilesNameNoApp,
  declaredAppKinds,
  discoverApps,
  isAppDirectory,
  readAppDeclarations,
} from "./app-declarations.js";
export type { AppDeclaration, AppDeclarationFailure, AppDeclarationSource, AppNameAllowance, AppNamesOptions, DiscoveredApp } from "./app-declarations.js";
export { SHARED_FILE_MAX_BYTES, readSharedFiles, sharedNameExempt } from "./repository-tree.js";
export { checkEnvironmentManifest } from "./environment-manifest.js";
export type {
  CommittedManifest,
  CommittedManifestDefect,
  CommittedManifestDeparture,
  EnvironmentManifestCheckFinding,
  EnvironmentManifestInput,
  EnvironmentManifestVerdict,
} from "./environment-manifest.js";

export { checkSearchDeclarations, searchableResourceTypes } from "./search-declarations.js";
export type {
  SearchDeclarationsFinding,
  SearchDeclarationsFindingKind,
  SearchDeclarationsInput,
  SearchDeclarationsVerdict,
  SnapshotSearchType,
} from "./search-declarations.js";

export { GOLDEN_DEPTH, GOLDEN_MIN_CASES, GOLDEN_RECALL_AT_TEN, GOLDEN_RECALL_FLOOR, runGoldenSet } from "./golden-set.js";
export type { GoldenCaller, GoldenCase, GoldenCaseResult, GoldenSetInput, GoldenSetVerdict } from "./golden-set.js";

// Run from an app's own tests, as its golden set is: no rule states what they hold, so neither is in `CHECKS`.
export { briefingTypesVerdict, playbookCallsVerdict } from "./playbooks.js";
export type {
  BriefingTypesFinding,
  BriefingTypesFindingKind,
  BriefingTypesInput,
  BriefingTypesVerdict,
  PlaybookCallsFinding,
  PlaybookCallsFindingKind,
  PlaybookCallsInput,
  PlaybookCallsVerdict,
  PlaybookDeclarationRow,
} from "./playbooks.js";

export { CHECKS } from "./checks.js";
export { renderEnforcementTable } from "./enforcement-table.js";
export type { Check } from "./checks.js";

export { APP_CHECKS, REPOSITORY_CHECKS, VISIBILITY_RULE, appView, checkRepository, readRepository, repositoryTree } from "./repository.js";
export type {
  AppCheck,
  AppView,
  LocatedFinding,
  RepositoryAgentDefinition,
  RepositoryAppOptions,
  RepositoryCheck,
  RepositoryFinding,
  RepositoryOptions,
  RepositoryReadOptions,
  RepositoryTree,
  RepositoryVerdict,
  RepositoryView,
  RuleFinding,
} from "./repository.js";


export {
  SANDBOX_KIT_EGRESS_EVENT,
  SANDBOX_KIT_HOSTS,
  SANDBOX_KIT_OUTPUT_MAX_BYTES,
  SANDBOX_KIT_SECOND_SECRET,
  SANDBOX_KIT_SECRET,
  runAgentSandboxKit,
} from "./sandbox-kit.js";
export type {
  SandboxKitAdapter,
  SandboxKitCheck,
  SandboxKitDeps,
  SandboxKitEgress,
  SandboxKitFile,
  SandboxKitIngest,
  SandboxKitOptions,
  SandboxKitProbes,
  SandboxKitReport,
  SandboxKitRequest,
  SandboxKitResult,
  SandboxKitRun,
} from "./sandbox-kit.js";
export { RESIZES_CONTENT, checkPageSpecAxe, checkViewportMeta } from "./page-checks.js";
export type { PageFile, PageFinding, PageSpecAxeOptions, PageVerdict } from "./page-checks.js";
export { MAX_DIFF_PIXEL_RATIO, MAX_DIFF_PIXELS, RENDERER_VARIABLE, checkScreenshotRenderer } from "./screenshot-renderer.js";
export type { ScreenshotRendererFinding, ScreenshotRendererOptions, ScreenshotRendererVerdict } from "./screenshot-renderer.js";
export { SIGN_IN_JOURNEY_TEST, checkSignInJourney } from "./sign-in-journey.js";
export type { SignInJourneyFile, SignInJourneyFinding, SignInJourneyInput, SignInJourneyVerdict } from "./sign-in-journey.js";
export { runReconcileKit } from "./reconcile-kit.js";
export type { ReconcileKitEffect, ReconcileKitFactory, ReconcileKitOptions, ReconcileKitProvider, ReconcileKitResult } from "./reconcile-kit.js";

export { checkMetricVisibility } from "./metric-visibility.js";
export type {
  MetricVisibilityCapability,
  MetricVisibilityDeclaration,
  MetricVisibilityFinding,
  MetricVisibilityFindingKind,
  MetricVisibilityInput,
  MetricVisibilityRole,
  MetricVisibilityVerdict,
} from "./metric-visibility.js";

export { HISTORY_ENTRY_FIELDS, TEXT_FIELDS, TRANSCRIPT_STORE_PATCH_ID, checkHistoryShape } from "./history-shape.js";
export type { HistoryShapeFinding, HistoryShapeVerdict } from "./history-shape.js";

export { checkDerivedSources, checkErasurePaths, checkTranscriptErasure } from "./derived-erasure.js";
export type { DerivedErasureFinding, DerivedErasureFindingKind, DerivedErasureVerdict, TranscriptAgent } from "./derived-erasure.js";
