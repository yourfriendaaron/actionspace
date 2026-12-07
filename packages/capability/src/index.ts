/**
 * The capability runtime (`contracts/capability.md`). Framework and SDK adapters
 * sit behind subpaths; `/testing` holds the context mint this entry must not
 * export (`contracts/guides/security.md` "Forbidden patterns").
 */

export { scopesForApp } from "./scopes.js";

export {
  DATA_CLASS_ORDER,
  AUDIT_THRESHOLD,
  atLeast,
  isDataClass,
  isSensitive,
} from "./data-class.js";
export type { DataClass } from "./data-class.js";

export {
  FILE_INTAKE_FACTS,
  FILE_KIND_MAX_BYTES,
  PRESIGNED_LINKS,
  UPLOAD_LINK_RATE_LIMIT,
  defineFileKind,
} from "./file-kind.js";
export type { FileIntakeFact, FileKind, PresignedLink, ScanStance, SerializedFileKind } from "./file-kind.js";
export {
  DIRECT_UPLOAD_KEY_PREFIX,
  DIRECT_UPLOAD_THRESHOLD_BYTES,
  FILE_REF_PATTERN,
  FILE_REF_SCHEMA_KEY,
  FILE_REF_UNATTACHED_SECONDS,
  HOST_FILE_DEADLINE_MS,
  HOST_FILE_PARAMS_META,
  UPLOAD_BODY_SECONDS,
  UPLOAD_PATH_PREFIX,
  UPLOAD_ROUTE,
  UPLOAD_TICKET_SECONDS,
  UPLOAD_TICKET_STATES,
  UPLOAD_TOOL_TEXT,
  createFileIntake,
  declaresFileIntake,
  defineFileIntake,
  fileRef,
  hostFileFields,
} from "./file-intake.js";
export type {
  DefineFileIntakeOptions,
  DirectUploadConfig,
  FileIntake,
  FileIntakeConfig,
  FileIntakeStore,
  FileRefValue,
  HostFileConfig,
  IntakeFile,
  PrunedTickets,
  ResolvedFile,
  UploadAnswer,
  UploadTicketInput,
  UploadTicketOutput,
  UploadTicketRecord,
  UploadTicketState,
  UploadTicketStore,
} from "./file-intake.js";

export {
  MARKUP_CONTENT_TYPES,
  SNIFF_BYTES,
  STORABLE_CONTENT_TYPES,
  compoundDirectoryInHead,
  compoundDirectoryRange,
  judgeContentType,
  sniffContentType,
} from "./sniff.js";
export type {
  MarkupContentType,
  SniffedContentType,
  SniffRefusal,
  SniffVerdict,
  StorableContentType,
} from "./sniff.js";

// Not `buildAuthzContext`: it mints the brand, and `./jwt` is its one caller.
export { claimsAreDegraded, isDelegated, limiterBucket } from "./context.js";
export type {
  AuthzContext,
  AuthzFacts,
  AuthzFields,
  ClaimStatus,
  OperatorContext,
  OperatorFields,
  Principal,
  PrincipalType,
  TokenRef,
} from "./context.js";

// Not `conceal` or `handlerOf`: either would run a handler outside the pipeline (`CAP-02`).
export {
  CONFIRMATIONS,
  CREATE_CONCURRENCY,
  DEFAULT_RATE_LIMITS,
  DEFAULT_TYPING_AHEAD_RATE_LIMIT,
  EFFECT_RESULT_TAG,
  INTERACTIVE_SURFACES,
  LIFECYCLE_STATES,
  SIDE_EFFECTS,
  SURFACES,
  SURFACE_FACTS,
  admittingScopes,
  contradictedSurfaces,
  defaultRateLimit,
  defaultSurfaces,
  deriveSurfaces,
  isAuditOptedOut,
  listVisibility,
  publishedFailureStates,
  resolveDefaults,
  typingAheadBucket,
  resourceTypes,
  singleResourceVisibility,
  visibilityBypassScope,
  watchedScope,
  reachedByAgent,
} from "./descriptor.js";
export type {
  AttestedOptOut,
  AuditStateAfterArgs,
  AuditStateAfterReader,
  AuditStateBeforeArgs,
  AuditStateBeforeReader,
  AuditStateDeclaration,
  AuditStateSide,
  Capability,
  CapabilityFields,
  Concurrency,
  Confirmation,
  DerivedSurface,
  EffectResults,
  FailureState,
  Idempotency,
  Lifecycle,
  MoneyMovementDeclaration,
  PayableRecordDeclaration,
  QualifiedResourceType,
  RateLimit,
  RegisteredCapability,
  ResolvedCapability,
  ResolvedDefaults,
  RestBinding,
  Reversal,
  SearchDeclaration,
  SearchRankingLeg,
  SearchedResourceType,
  SideEffect,
  SpendCap,
  Surface,
  SurfaceFact,
  SurfaceFacts,
  Visibility,
  WatchCapability,
  WatchDeclaration,
  WatchedType,
} from "./descriptor.js";

export {
  AUTH_FAILURE_REASONS,
  SIGN_IN_REFUSAL_DETAILS,
  DENIED_REASONS,
  STATUS_BY_CODE,
  TITLE_BY_CODE,
  BadRequest,
  ClientOutdated,
  Conflict,
  DomainError,
  Forbidden,
  Gone,
  Indeterminate,
  InternalError,
  InvalidInput,
  InvalidToken,
  Locked,
  NotFound,
  RateLimited,
  ServiceUnavailable,
  SpendCapReached,
  codeFor,
  isErrorCode,
  problemDetails,
  secondsToSpendWindowReset,
  statusFor,
} from "./errors.js";
export type {
  AuthFailureReason,
  SignInRefusalDetail,
  SignInRefusalReason,
  DeniedReason,
  ErrorCode,
  ProblemDetails,
  ProblemExtensions,
  ProblemIssue,
} from "./errors.js";

export { logAuthFailure } from "./surfaces/edge.js";
export type { AuthFailureSurface } from "./surfaces/edge.js";

export { COMMON_LOG_FIELDS, LOG_LEVELS, PLATFORM_EVENTS, mergeLogEvents } from "./log-events.js";
export type { LogEventCatalog, LogEventSpec, LogLevel, PlatformEvent } from "./log-events.js";
export { readContextIndex, type ContextIndexArgs, type ContextIndexOutcome, type ContextIndexRead } from "./agent-context-index.js";

export { Registry, assertDescriptorComplete, define, registry } from "./registry.js";
export type {
  SerializedCapability,
  SerializedMoneyMovement,
  SerializedAgentDefinition,
  SerializedDerivedType,
  RegistryAgentDefinition,
  SurfaceMatrixCell,
  SurfaceMatrixFact,
  SurfaceMatrixRow,
} from "./registry.js";

export {
  AUDIT_ACTION_PATTERN,
  AUDIT_EXTRA_KEY_MAX,
  AUDIT_EXTRA_MAX_KEYS,
  AUDIT_EXTRA_VALUE_MAX,
  AUDIT_REQUEST_IP_MAX,
  AUDIT_REQUEST_USER_AGENT_MAX,
  AUDIT_INGEST_CAPS,
  AUDIT_RESOURCE_ID_DIGEST_PREFIX,
  AUDIT_RESOURCE_ID_MAX,
  AUDIT_SECRET_SHAPES,
  BUILD_STAMP_PATTERN,
  assertNoKernelFields,
  assertRegistryDigestMatches,
  auditIngestRequestSchema,
  auditOutcomeFor,
  auditStateDigest,
  boundAuditRequestMeta,
  buildStamp,
  fitAuditExtra,
  fitAuditResourceId,
  fitAuditText,
  wellFormedAuditText,
  parseBuildStamp,
  secretShapeIn,
} from "./audit.js";
export type {
  BuildStampParts,
  AuditEmitter,
  AuditEnvelope,
  AuditExternalRef,
  AuditExtraRefusal,
  AuditIngestRequest,
  AuditPrincipal,
  AuditResult,
  AuditSecretShape,
  AuditStateDigest,
  AuditStateDigestInput,
} from "./audit.js";

export type {
  AuditOutbox,
  BudgetKey,
  BudgetLedger,
  SpendOwner,
  SpendWorkload,
  CapabilityRuntimePorts,
  ChangeMarkPage,
  ChangeMarkQuery,
  ChangeMarkReader,
  ChangeMarkStore,
  DomainHandles,
  EffectsPort,
  ReconcileAnswer,
  ReconciledSent,
  EffectIntent,
  EffectRefusal,
  KeptIntent,
  FreezeCachePolicy,
  FreezeStore,
  IdempotencyClaim,
  IdempotencyStore,
  Logger,
  RateLimiter,
  EmbedContext,
  EmbedRole,
  EmbeddedEntry,
  Embedder,
  EmbeddingDistance,
  EmbeddingFillPort,
  KeywordScorer,
  OrderedLegSql,
  RankingLeg,
  RankingLegInput,
  RankingLegSql,
  RelationStore,
  ReportedSpend,
  SearchCaller,
  SearchEmbedding,
  SearchInput,
  SearchItem,
  SearchPage,
  SearchPort,
  SearchProjection,
  SearchProjectionPort,
  SearchReadableType,
  SearchRecord,
  SearchRelationship,
  SearchSubjectType,
  SearchVisibility,
  SharedKey,
  UnembeddedEntry,
  UnitHandle,
  UnitOfWork,
  VisibilitySession,
  ExtractionOutput,
  ExtractionRequest,
  LargeModelPort,
  ModelPort,
  ModelReply,
  NextCallOutput,
  NextCallRequest,
  ProposableCall,
  SmallModelPort,
  SmallModelRequest,
  TokenEstimator,
  WritingOutput,
  WritingRequest,
  ObjectLink,
  ObjectStore,
  StoredObject,
  StoredObjectPage,
} from "./ports.js";
export { ModelCallFailed } from "./ports.js";
export type { SpendCapSource } from "./ports.js";
export type { AddressLookup, PersonBinding, PersonBindingOutcome } from "./address-lookup.js";
export { ADDRESS_LOOKUP_BATCH_LIMIT, AddressBatchTooLarge, bindPerson } from "./address-lookup.js";
export type { RoleLookup } from "./role-lookup.js";

// The object store (`DATA-23`, `SEC-29`).
export {
  DOWNLOAD_LINK_MAX_SECONDS,
  ObjectStoreError,
  UPLOAD_LINK_MAX_SECONDS,
  attachmentDisposition,
  createS3DirectUpload,
  createS3ObjectStore,
  isObjectKey,
  newObjectKey,
} from "./object-store.js";
export type { S3DirectUploadConfig, S3ObjectStoreConfig } from "./object-store.js";

export { assertPortsFor, createInvoker } from "./pipeline.js";
export type { Invoke, InvocationMeta, InvokerOptions } from "./pipeline.js";
export type {
  AuditExtraValue,
  EffectContext,
  EffectOutcome,
  EffectPayload,
  EffectPrincipal,
  EffectResult,
  ExternalEffect,
  InvocableCapability,
  InvokeCapability,
  InvocationContext,
  InvokedBy,
  VisibilityPredicate,
} from "./invocation-context.js";
export { isDecimalAmount, reportedMicroUnits } from "./invocation-context.js";
export { isMachineCaller, requireMachineCaller } from "./machine-caller.js";
export type { MachineCaller } from "./machine-caller.js";

export {
  DEFAULT_MAX_RESPONSE_BYTES,
  DEFAULT_RETRY_DELAY_MS,
  OutboundCallFailed,
  OutboundResponseTooLarge,
  createSingleFlightToken,
  fetchWithDeadline,
  retryAfterMs,
} from "./fetch-with-deadline.js";
export type {
  FetchWithDeadlineOptions,
  OutboundFailureReason,
  OutboundRetry,
  SingleFlightTokenOptions,
} from "./fetch-with-deadline.js";

export {
  AuditEnvelopeRefused,
  DEFAULT_KERNEL_FETCH_TIMEOUT_MS,
  createKernelAuditEmitter,
  createKernelFreezeStore,
  createOutboxDrain,
  isAuditEnvelopeRefusal,
} from "./audit-client.js";
export type {
  AuditOutboxDrain,
  AuditQuarantineBacklog,
  KernelAuditConfig,
  KernelFreezeConfig,
  OutboxDrainReport,
  StagedAuditRow,
} from "./audit-client.js";

// For consumers that must match its bytes (`API-13`, `AUD-16`).
export { canonicalize, sha256Hex } from "./canonical.js";
export { AgentRefs, agentRef, standaloneId, type AgentRefsOptions } from "./agent-refs.js";

export { parseArgs, runCli } from "./surfaces/cli.js";
export type { CliDeps, CliResult } from "./surfaces/cli.js";
export { JobStepsFailed, runJob, runSteps } from "./surfaces/job.js";
export type { JobDeps, JobStep } from "./surfaces/job.js";
// For an app's own `ui` adapter (`API-19`).
export { coerceScalars, declaredType } from "./surfaces/coerce.js";
export { assertCorsPolicy, corsResponseHeaders, securityHeaders } from "./surfaces/security-headers.js";
export type { AppCspOptions, CorsPolicy, CspProfile } from "./surfaces/security-headers.js";

export {
  DEEP_LINK_PATTERN,
  DEFAULT_PAGE_SIZE,
  PAGE_SIZES,
  SORT_ORDERS,
  SEARCH_SHARED_KEYS_MAX,
  SEARCH_TEXT_MAX,
  TYPING_AHEAD_MIN_CHARS,
  SHARED_KEY_MATCH,
  SHARED_KEY_VALUE_MAX,
  isDeepLink,
  listInput,
  isListOutput,
  listCompleteness,
  listOutput,
  pageResult,
  pageWindow,
  VECTOR_LEG_STATES,
  searchInput,
  searchOutput,
} from "./pagination.js";
export type { ListCompleteness, PageSize, SearchInputSchema, SearchOutputSchema, VectorLegState } from "./pagination.js";
// A metric: an aggregate capability with a capped series, not a list (`CAP-06`, `API-10`).
export {
  METRIC_BETTER,
  METRIC_DEFINITION_MAX,
  METRIC_GRAINS,
  METRIC_LABEL_MAX,
  METRIC_OWNER_MAX,
  METRIC_SERIES_CAP,
  METRIC_VISIBILITY,
  TIME_ZONE_MAX,
  bucketCount,
  isTimeZone,
  metricInput,
  metricOf,
  metricOutput,
  metricResult,
} from "./metric.js";
export type {
  MetricBetter,
  MetricCounting,
  MetricDeclaration,
  MetricDefinition,
  MetricGrain,
  MetricNumbers,
  MetricPeriod,
  MetricResult,
  MetricSeriesRow,
  MetricVisibility,
} from "./metric.js";
// The preset periods a metric is read by, one vocabulary for pages and dashboards.
export { METRIC_PERIODS, resolvePeriod } from "./metric-periods.js";
export type { MetricPresetPeriod } from "./metric-periods.js";
// A dashboard: panels declared in code, read through `describe_dashboard`, which returns inputs, not numbers.
export { DASHBOARD_PANELS_MAX, DASHBOARD_VIEWS, defineDashboards } from "./dashboard.js";
export type { Dashboard, DashboardPanel, DashboardView, DefineDashboardsOptions, DescribeDashboard } from "./dashboard.js";
// A metric subscription: its four notification kinds, its five capabilities and the store port they write through.
export {
  METRIC_DENIAL_REASONS,
  METRIC_ENDED_NOTICE_TTL_SECONDS,
  METRIC_NOTICE_TTL_SECONDS,
  METRIC_NOTIFICATION_KINDS,
  METRIC_SCHEDULE_EVERY,
  METRIC_SUBSCRIPTION_END_REASONS,
  METRIC_SUBSCRIPTION_PAGE,
  METRIC_SUBSCRIPTION_RESOURCE_TYPE,
  METRIC_SUBSCRIPTION_STATES,
  METRIC_SUBSCRIPTIONS_PER_USER,
  METRIC_THRESHOLD_DIRECTIONS,
  METRIC_THRESHOLD_EVERY_SECONDS,
  defineMetricSubscriptions,
  evaluateMetricSubscription,
  formatMetricChange,
  formatMetricValue,
  localDate,
  metricEvaluationFailureKey,
  metricEvaluationKey,
  metricNoticeParameters,
  metricNotificationKinds,
  metricSubscriptionInput,
  nextScheduledFire,
} from "./metric-subscription.js";
export type {
  DefineMetricSubscriptionsOptions,
  MetricDenialReason,
  MetricEvaluationOutcome,
  MetricEvaluationStep,
  MetricNotice,
  MetricNotificationKinds,
  MetricScheduleEvery,
  MetricSubscriptionCapabilities,
  MetricSubscriptionEndReason,
  MetricSubscriptionExpected,
  MetricSubscriptionInputValue,
  MetricSubscriptionOrigin,
  MetricSubscriptionPatch,
  MetricSubscriptionRecord,
  MetricSubscriptionState,
  MetricSubscriptionStore,
  MetricSubscriptionTrigger,
  MetricThresholdDirection,
  NewMetricSubscription,
} from "./metric-subscription.js";
// The evaluation job: each due subscription evaluated as its subscriber (`ARCH-23`, `IDN-04`).
export {
  METRIC_EVALUATION,
  defineDueMetricSubscriptions,
  metricEvaluationRunsPerWindow,
  metricFailureBackoffSeconds,
  runMetricEvaluations,
} from "./metric-evaluation-job.js";
export type {
  DefineDueMetricSubscriptionsOptions,
  DueMetricSubscription,
  DueMetricSubscriptionRow,
  MetricEvaluationExchange,
  MetricEvaluationGrant,
  MetricEvaluationJobDeps,
  MetricEvaluationRunReport,
  MetricEvaluationSettings,
  MetricFailureBackoff,
  ReadDueMetricSubscriptions,
} from "./metric-evaluation-job.js";
// The continuation form of a list (`API-10`): a declared reason and an opaque, signed cursor.
export {
  CONTINUATION_REASONS,
  CURSOR_KEY_MIN_BYTES,
  CURSOR_MAX_LENGTH,
  DEFAULT_CURSOR_MAX_AGE_SECONDS,
  continuationInput,
  continuationOutput,
  decodeCursor,
  encodeCursor,
} from "./continuation.js";
export type { Continuation, ContinuationReason, CursorKey } from "./continuation.js";
// Key-kind filters and what a link capability is given (`API-12`).
export { givenKey, givenRecord, keyFilter, readListFilters } from "./filters.js";
export type {
  GivenRecordSchema,
  KeyFilterDeclaration,
  KeyFilterSchema,
  KeyValueSchema,
  LinkDeclaration,
  ListFilters,
} from "./filters.js";
// Notification kinds and staging (`NTF-02`, `NTF-03`); the drain delivers.
export {
  EMAIL_DATA_CLASS_CEILING,
  NOTIFICATION_CHANNELS,
  NOTIFICATION_COUNT_KEY,
  NOTIFICATION_KINDS_KEY,
  NOTIFICATION_KINDS_SEPARATOR,
  NOTIFICATION_KIND_NAME_PATTERN,
  NOTIFICATION_SUBJECT_MAX,
  NOTIFICATION_TEXT_MAX,
  NOTIFICATION_HTML_MAX_BYTES,
  NOTIFICATION_LINKS_MAX,
  NotificationRenderRefused,
  defineNotificationKind,
  fitNotificationLabel,
  fitNotificationSubject,
  identifierIn,
  inertText,
  notificationExpiresAt,
  notificationKindProblem,
  recordNotificationStaged,
  renderNotification,
} from "./notification.js";
export type {
  NotificationBody,
  NotificationChannel,
  NotificationHtmlBlock,
  NotificationInline,
  NotificationInlines,
  NotificationKind,
  NotificationKindDeclaration,
  NotificationLink,
  NotificationOrigin,
  NotificationRenderRefusal,
  NotificationStagingPort,
  RenderedNotification,
  StagedNotification,
} from "./notification.js";
// The notification drain (`NTF-07`, `NTF-08`): the scheduled delivery through a message provider.
export {
  NOTIFICATION_DRAIN,
  NotificationDrainFailed,
  createNotificationDrain,
  heldNotificationTimingRelations,
  isMessageContentRefusal,
  notificationBackoffSeconds,
  notificationProviderKey,
} from "./notification-drain.js";
export type {
  MessageProvider,
  MessageSendResult,
  NotificationDrainBacklog,
  NotificationDrainCounts,
  NotificationDrainDeps,
  NotificationDrainReport,
  NotificationDrainRow,
  NotificationDrainRun,
  NotificationDrainSettings,
  NotificationDrainStore,
  NotificationOutcome,
  NotificationRowUpdate,
  NotificationSendWindow,
  OutboundMessage,
} from "./notification-drain.js";
// A display's entry into an app (`IDN-09` 9a, RFC 8628).
export {
  createDisplayEntry,
  createDisplayTokenCache,
  DISPLAY_ENTRY_FAILURE_REASONS,
  resetDisplayTokenCache,
  RETIRED_REFRESH_GRACE_MS,
  sharedDisplayTokenCache,
} from "./display-entry.js";
export type {
  CachedDisplayAccess,
  DisplayAccess,
  DisplayEnrollment,
  DisplayEntry,
  DisplayEntryFailureReason,
  DisplayEntryOptions,
  DisplayFetch,
  DisplaySessionState,
  DisplayTokenCache,
  SessionPort,
} from "./display-entry.js";
// The app's change read (`CAP-29`, `DATA-14`).
export {
  MAX_CHANGE_TYPES,
  defineListChanges,
  listChangesInput,
  listChangesOutput,
} from "./changes.js";
export type {
  DefineListChangesOptions,
  ListChangesInput,
  ListChangesOutput,
} from "./changes.js";
// The app's one search (`CAP-20`).
export {
  DEFAULT_CHUNK_CHARS,
  DEFAULT_EMBEDDING_FILL_BATCH,
  DEFAULT_EMBED_WAIT_MS,
  DEFAULT_FILL_EMBED_WAIT_MS,
  EMBEDDING_FILL_BATCH_MAX,
  EXTERNAL_ROW_ID_PATTERN,
  KEY_KINDS,
  RENDER_DATA_KEY_PATTERN,
  chunkProse,
  defineEmbeddingFill,
  defineSearch,
  embeddableResourceTypes,
  keyKind,
  recordCard,
  recordSearchWrite,
  searchResourceType,
} from "./search.js";
export type {
  AnySearchResourceType,
  DefineEmbeddingFillOptions,
  DefineSearchOptions,
  EmbeddingFillHandle,
  KeyKind,
  RecordCard,
  SearchCapabilityHandle,
  SearchCard,
  SearchResourceType,
  SearchResourceTypeDeclaration,
  SharedKeyDeclaration,
} from "./search.js";
// Briefing types, playbooks and the pack capability.
export {
  MATCH_REASONS,
  PACK_FLOOR_CARDS,
  PACK_TOKEN_CAP,
  PLAYBOOK_CALLS_MAX,
  PLAYBOOK_HOP_LIMIT,
  PLAYBOOK_NAMES_MAX,
  PLAYBOOK_NAME_MAX,
  definePack,
  definePlaybooks,
  derivePlaybookCalls,
  estimateTokens,
  packCards,
  packDates,
} from "./playbook.js";
export type {
  DefinePackOptions,
  DefinePlaybooksOptions,
  MatchReason,
  Pack,
  PackCapabilityHandle,
  PackCard,
  PackCards,
  PackRun,
  PlaybookCall,
  PlaybookDeclaration,
  PlaybookRunInput,
  PlaybookTableRow,
  Playbooks,
  SerializedPlaybook,
} from "./playbook.js";
// The briefing capability, its drafts and the scripted model ports.
export {
  BRIEFING_BODY_MAX,
  BRIEFING_LOOP_MODEL_CALLS_MAX,
  BRIEFING_REQUEST_TOKENS,
  BRIEFING_SENDER_MAX,
  BRIEFING_SUBJECT_MAX,
  CITATION_KEY_PATTERN,
  DRAFT_CITES_MAX,
  DRAFT_REJECTIONS,
  DRAFT_TEXT_MAX,
  EXTRACTION_OUTCOMES,
  EXTRACTION_REFUSALS,
  SCRIPTED_SPEND,
  carriesId,
  defineBriefing,
  defineDrafts,
  scriptedLargeModel,
  scriptedModel,
  scriptedSmallModel,
  writtenCitations,
} from "./briefing.js";
export type {
  BriefingCapabilityHandle,
  BriefingOutput,
  DefineBriefingOptions,
  DefineDraftsOptions,
  DraftRejection,
  DraftStore,
  DraftToStage,
  ExtractionRefusal,
  ScriptedModel,
  ScriptedReply,
  SendDraftHandle,
  StageDraftHandle,
} from "./briefing.js";
// The boot refusal (`WF-21`, `contracts/guides/environments.md` "Closed within an environment").
export {
  CLIENT_KINDS,
  ENVIRONMENT_MANIFEST_FINDINGS,
  EnvironmentManifestRefused,
  acknowledgedEnvironmentDepartures,
  environmentManifestHostnames,
  loadEnvironmentManifest,
  validateEnvironmentManifest,
} from "./environment-manifest.js";
export type {
  ClientKind,
  EnvironmentIdentityProvider,
  EnvironmentManifest,
  EnvironmentManifestApp,
  EnvironmentManifestClient,
  EnvironmentManifestContext,
  EnvironmentManifestDeparture,
  EnvironmentManifestFinding,
  EnvironmentManifestFindingName,
  EnvironmentManifestRelyingParty,
  EnvironmentManifestSecret,
  EnvironmentManifestSeed,
  EnvironmentSeedEntry,
} from "./environment-manifest.js";
export { resealExternal, wrapExternal } from "./external.js";
export { nowLine } from "./now-line.js";
export { restageOnVersionMove } from "./restage.js";
export type { RestageArgs, RestageVerdict } from "./restage.js";
export { TlsConfigRefused, ingressTerminatedTls } from "./surfaces/ingress-tls.js";
export type { TlsIngress, TlsTermination } from "./surfaces/ingress-tls.js";
export { errorLogFields, redactSecrets } from "./redact.js";
export * from "./agent-ports.js";
export {
  BoundedJson,
  BoundedJsonObject,
  MANDATE_MAX_AGENTS,
  MANDATE_WINDOWS,
  MandateCap,
  MandateEntry,
  MandateGrant,
  MandateTarget,
  boundsSchemaReadable,
  boundsSchemaSha256,
  mandateBoundsIssues,
  mandateGrantJcs,
  mandateGrantSha256,
  targetSnapshotSha256,
} from "./mandate-grant.js";
export type { MandateWindow } from "./mandate-grant.js";
export { admitAgent, assertAgentDefinitionStages, endReplacedWider, enqueuedIdentity, isDemoted, mandateStanding, onRequestOutwardIssues, policiesOf } from "./agent-admission.js";
export type { AdmittedMandate, MandatePolicies, MandateStanding } from "./agent-admission.js";
export type { AdmissionRegistry, AgentAdmission, EnqueuedIdentity } from "./agent-admission.js";
export { AUTHORITY_ID_KEY, AUTHORITY_MODE_KEY, ENVELOPE_ID_KEY } from "./invocation-record.js";
export {
  AgentTokenRefused,
  KERNEL_ENVELOPE_PATHS,
  createKernelAgentTokenPort,
  createKernelEnvelopePort,
  createKernelMitigationPort,
} from "./agent-authority-client.js";
export type { KernelAgentTokenConfig, KernelEnvelopeConfig } from "./agent-authority-client.js";
export { createMemoryEnvelopePort, inactiveEnvelope } from "./memory-agent-envelope.js";
export type { MemoryEnvelopePort } from "./memory-agent-envelope.js";
export { createMemoryAgentTokenPort } from "./memory-agent-token.js";
export type { AgentTokenExchange, MemoryAgentTokenPort } from "./memory-agent-token.js";
export {
  AGENT_SANDBOX_TAGS,
  agentSandboxOutputBytes,
  capAgentSandboxResult,
  ingestSandboxResult,
  runAgentSandbox,
} from "./agent-sandbox.js";
export { createKernelAgentLedger, createKernelModelSpendLedger, type KernelModelSpendConfig } from "./model-spend-client.js";
export {
  MODEL_SPEND_RECOVERY_WINDOW_SECONDS,
  createMemoryAgentLedger,
  createMemoryModelSpendLedger,
  type MemoryAgentLedger,
  type MemoryAgentLedgerBucket,
  type MemoryAgentLedgerMandate,
  type MemoryAgentLedgerReservation,
  type MemoryModelSpendBucket,
  type MemoryModelSpendLedger,
  type MemoryModelSpendReservation,
} from "./memory-agent-model-spend.js";
export { checkDispatch, holdEffect, introspectForDispatch, liveDispatchVerdict } from "./dispatch.js";
export { runPreDispatch } from "./dispatch.js";
export type { DispatchCheckVerdict, HoldVerdict, PreDispatchCheck, TerminalRefusal } from "./dispatch.js";
// The capability side of money movement (`CAP-34`, `CAP-31a`, `CAP-30g`) and payees (`SEC-34`).
export {
  MONEY_DIRECTIONS,
  MONEY_VERSION_FIELD,
  PayeeRefused,
  REFUND_AMOUNT_FIELD,
  collectionOccurrence,
  createMoneyChecks,
  moneyEffectRefusal,
  moneyInputFindings,
  moneyOperationId,
  payableOf,
  recordRefOf,
} from "./money.js";
export type { MoneyChecks, MoneyChecksOptions, PayeeRefusalReason } from "./money.js";
export { PAYEE_RESOURCE_NAME, isPayeeResourceType, payeeDetailsHash } from "./payees.js";
export type { PayeeDetails } from "./payees.js";
export { HELD_EFFECT_DRAIN, createHeldEffectDrain, heldEffectInboxLatestSeconds } from "./held-effect-drain.js";
export type { HeldEffectDrainDeps, HeldEffectDrainReport, HeldEffectDrainSettings } from "./held-effect-drain.js";
export {
  RECONCILIATION_DRAIN,
  createReconciliationDrain,
  reconcileUnresolvedLatestSeconds,
  reconciliationTimingRelations,
} from "./reconciliation-drain.js";
export type { ReconcileStep, ReconciliationDrainDeps, ReconciliationDrainReport, ReconciliationDrainSettings } from "./reconciliation-drain.js";
export { RECONCILE_WINDOW_SECONDS } from "./dispatch.js";
export { MITIGATION_DRAIN, createMitigationDrain, mitigationTimingRelations } from "./mitigation-drain.js";
export type {
  MitigationActArgs,
  MitigationDrainDeps,
  MitigationDrainReport,
  MitigationDrainSettings,
  MitigationKernelPort,
  MitigationMandate,
  MitigationHandOffReason,
  MitigationStep,
  ReportedMitigation,
} from "./mitigation-drain.js";
export { createMemoryHeldEffectStore } from "./memory-agent-held-effects.js";
export type { MemoryHeldEffectStore } from "./memory-agent-held-effects.js";
// The money records (`CAP-34`, `DATA-12`): the store port, its memory store, and the drift lines both stores log.
export {
  COLLECTION_STATES,
  MONEY_OUTCOME_KINDS,
  PAYOUT_STATES,
  REFUND_SOURCES,
  REFUND_STATES,
  assertMoney,
  createMemoryMoneyStore,
  logPaymentAmountMismatch,
  logVendorRefundUnrecorded,
  refundRemainder,
} from "./money-store.js";
export type {
  CollectionRecord,
  CollectionState,
  MemoryMoneyStore,
  MemoryOutcomeRow,
  MoneyOutcomeKind,
  MoneyOutcomeWatch,
  MoneyOutcomeWatchWrite,
  MoneyStore,
  PayableRef,
  PayeeRecord,
  PayeeWrite,
  PaymentRecord,
  PayoutRecord,
  PayoutState,
  RefundRecord,
  RefundRefusal,
  RefundSource,
  RefundState,
  Refundable,
} from "./money-store.js";
// The money outcome drain (`CONN-22d`): every sent movement's outcome, polled on the app's tick.
export { MONEY_OUTCOME_DRAIN, drainMoneyOutcomes, moneyOutcomeTimingRelations, moneyOutcomeWatchOf } from "./money-outcome-drain.js";
export type { MoneyOutcomeDrainDeps, MoneyOutcomeDrainReport, MoneyOutcomeDrainSettings } from "./money-outcome-drain.js";
// The channel-provider port (`CNT-03`, `CNT-07`, `CNT-08`, `CONN-20`); its scripted stand-in is in `./testing`.
export {
  CONTACT_CHANNELS,
  INBOUND_TIMESTAMP_TOLERANCE_SECONDS,
  SCRIPTED_CHANNEL_PROVIDER,
  isContactChannel,
  receiptDeliveryId,
} from "./contact-channel.js";
export type {
  ChannelDeliveryStatus,
  ChannelProvider,
  ChannelReceiptStatus,
  ChannelSendOptions,
  ChannelSendRequest,
  ChannelSendResult,
  ContactChannel,
  InboundItem,
  InboundRefusal,
  InboundRequest,
  InboundVerification,
  RenderedContactMessage,
  ResolveAddress,
  VerifiedInbound,
} from "./contact-channel.js";
// The payment port (`CONN-22`); its scripted stand-in and kit are in `./testing`.
export {
  DEFAULT_PAYMENT_OUTCOME_WINDOWS,
  MONEY_STATES,
  PAYMENT_OPERATIONS,
  PAYMENT_PROVIDER_NAME,
  PAYMENT_RAILS,
  PAYMENT_REFUSAL_REASONS,
  currencyExponent,
  isMinorAmount,
  isMoneyState,
  isPaymentRail,
  paymentDescriptionText,
} from "./payment-provider.js";
export type {
  CancelCollectionAccepted,
  CancelCollectionRequest,
  FeeCeiling,
  MoneyState,
  PaymentCall,
  PaymentDescription,
  PaymentLinkAccepted,
  PaymentLinkRequest,
  PaymentMoveOperation,
  PaymentOperation,
  PaymentOutcomeWindows,
  PaymentProvider,
  PaymentRail,
  PaymentReconcileAnswer,
  PaymentReconciled,
  PaymentRefusalReason,
  PaymentRefused,
  PaymentResult,
  PaymentRetryable,
  PaymentStatus,
  PaymentStatusRequest,
  PayoutAccepted,
  PayoutRequest,
  RefundAccepted,
  RefundRequest,
} from "./payment-provider.js";
// The contacts domain (`CNT-01` to `CNT-04`, `CNT-06`, `CNT-09`, `CNT-10`): kinds, consent, staging and the contact effects adapter.
export {
  CONSENT_CAPABILITY,
  CONSENT_STATES,
  CONTACT_CAPABILITIES,
  CONTACT_CLAIM_LEASE_SECONDS,
  CONTACT_DELIVERY_OUTCOMES,
  CONTACT_KIND_NAME_PATTERN,
  CONTACT_LOCALE_PATTERN,
  CONTACT_MESSAGE_FINAL,
  CONTACT_MESSAGE_OWED,
  CONTACT_MESSAGE_RESOURCE_TYPE,
  CONTACT_MESSAGE_STATUSES,
  CONTACT_PURPOSE_PATTERN,
  CONTACT_RATE_LIMITS,
  CONTACT_RESOURCE_TYPE,
  CONTACT_RETENTION_DAYS,
  CONTACT_RETRY_BACKOFF_SECONDS,
  CONTACT_SCOPES,
  CONTACT_TEXT_MAX,
  ContactMessageNotFound,
  ContactRenderRefused,
  DISCLOSURE_LABEL_MAX,
  RECEIPT_WINDOW_SECONDS,
  WHATSAPP_WINDOW_SECONDS,
  afterQuietHours,
  afterRateLimits,
  assertContactKinds,
  contactKindLocales,
  contactKindNames,
  contactKindProblem,
  contactLocaleFor,
  contactMessageEffect,
  contactMessageInboxPost,
  contactMessageKey,
  contactMessagePayloadHash,
  createContactEffects,
  defaultDisclosureLabel,
  defineContactKind,
  defineContacts,
  disclosureLabelFor,
  localesWithoutLabel,
  receiptChanges,
  recordContactMessageStaged,
  renderContactMessage,
  withContactEffects,
} from "./contacts.js";
export type {
  ConsentAnswer,
  ConsentEvidence,
  ConsentRecord,
  ConsentState,
  ContactDeliveryOutcome,
  ContactDispatchView,
  ContactEffects,
  ContactEffectsConfig,
  ContactErasure,
  ContactKind,
  ContactKindDeclaration,
  ContactMessageOrigin,
  ContactMessagePatch,
  ContactMessageRow,
  ContactMessageStatus,
  ContactMessageStore,
  ContactRecordWrite,
  ContactRenderRefusal,
  ContactRenderResult,
  ContactSendAnswer,
  ContactView,
  ContactsCapabilities,
  ContactsStore,
  DefineContactsOptions,
  QuietHours,
  ReceiptRecorded,
  RenderedContact,
  StageContactMessageResult,
  StagedContactMessage,
} from "./contacts.js";
// The contact dispatch drain (`CNT-06c`, `CNT-07`): `deliver_contact_messages` once a minute.
export {
  CONTACT_DELIVER_SCOPE,
  CONTACT_DISPATCH_DRAIN,
  contactDrainTimingRelations,
  createContactDispatchDrain,
  defineDeliverContactMessages,
} from "./contact-drain.js";
export type {
  ContactDispatchDrainDeps,
  ContactDispatchDrainReport,
  ContactDispatchDrainRun,
  ContactDispatchDrainSettings,
  ContactDrainStore,
  ContactMissedReason,
} from "./contact-drain.js";
export { CONTACTS_COORDINATOR_SETTING, contactsCoordinatorSub } from "./contacts.js";
export type { InboundDeliveryWrite, InboundMessageView, InboundRefView, UnmatchedInboundWrite } from "./contacts.js";
// The verified webhook (`CONN-20`, `CNT-05`, `CNT-08`): the route, `record_inbound_delivery` and `read_inbound_contact_message`.
export {
  INBOUND_MESSAGE_TAG,
  INBOUND_DELIVERY_RESOURCE_TYPE,
  INBOUND_ITEMS_MAX,
  INBOUND_SCOPE,
  INBOUND_TEXT_MAX,
  RECORD_INBOUND_DELIVERY,
  READ_INBOUND_CONTACT_MESSAGE,
  READ_INBOUND_MANDATE_BOUNDS,
  WEBHOOK_BODY_MAX_BYTES,
  WEBHOOK_LIMITS,
  createWebhookRoute,
  defineRecordInboundDelivery,
  defineReadInboundContactMessage,
  contactsInboxPost,
  inboundInboxPost,
  serveWebhook,
  webhookPath,
} from "./webhooks.js";
export type {
  ContactMessageTriggers,
  ContactTaskRoute,
  DefineReadInboundContactMessageOptions,
  DefineRecordInboundDeliveryOptions,
  RecordInboundDeliveryInput,
  RecordInboundDeliveryOutput,
  WebhookAnswer,
  WebhookRequest,
  WebhookRouteConfig,
} from "./webhooks.js";
export { KERNEL_INBOX_PROVIDER, StagedActNotFound, sendKernelInboxEffect, withInboxEffects } from "./inbox-effects.js";
export type { AppEffects, InboxEffectsOptions } from "./inbox-effects.js";
export { InboxPostRefused, KERNEL_INBOX_POST_PATH, createKernelInboxClient } from "./kernel-inbox-client.js";
export type { KernelInboxConfig } from "./kernel-inbox-client.js";
export {
  DEFAULT_MODEL_CREDENTIAL_TTL_MS,
  KERNEL_MODEL_CREDENTIAL_READ_PATH,
  ModelCredentialReportRefused,
  SecretNotHeld,
  createKernelModelCredentialReport,
  createMemorySecretStore,
  createModelCredentialReader,
  withModelCredential,
} from "./model-credential.js";
export type {
  KernelModelCredentialReportConfig,
  ModelCredentialEntry,
  ModelCredentialRead,
  ModelCredentialReader,
  ModelCredentialReaderOptions,
  ModelCredentialValue,
  SecretStoreReader,
  SecretStoreWriter,
} from "./model-credential.js";
export { createMemoryInboxPort } from "./memory-agent-inbox.js";
export type { MemoryInboxPort } from "./memory-agent-inbox.js";
export { WORKER_ENVELOPE_LIMITS, boundsWithin, narrowWorkerEntries, narrowWorkerEnvelope } from "./worker-envelope.js";
export type { WorkerEntriesNarrowing, WorkerEntryAsk, WorkerEnvelopeAsk, WorkerEnvelopeNarrowing, WorkerEnvelopeParent } from "./worker-envelope.js";

// as-7om.2
export { dispatchEffect, wrapsIndeterminate } from "./dispatch-effect.js";
export type { DispatchEffectPorts, DispatchEffectResult, KeepIndeterminate } from "./dispatch-effect.js";

// as-7om.4
export { mandateEnded, mandateStands } from "./live-authority.js";
export type { MandateRowWindow } from "./live-authority.js";

// as-7om.1
export { liveAuthorityVerdict } from "./live-authority.js";
export type {
  EnvelopeAuthorityExpectation,
  LiveAuthorityPoint,
  LiveAuthorityRefusal,
  LiveAuthorityVerdict,
  ReserveAuthorityExpectation,
  ReserveAuthoritySubject,
} from "./live-authority.js";

// as-7om.3
export type {
  AgentBudgetRow,
  AgentLedgerBucketKind,
  AgentLedgerFacts,
  AgentLedgerMandate,
  AgentLedgerPlan,
  AgentTaskBucketRow,
  MandatedAct,
  ModelRound,
  PlannedBucket,
} from "./agent-reservation.js";
export {
  MANDATED_ACT_DEADLINE_SECONDS,
  MICRO_PER_MINOR,
  agentLedgerBucketFits,
  agentLedgerBucketKey,
  agentLedgerRetryAfter,
  agentReservationDimensions,
  agentReservationDirection,
  finishMandatedAct,
  finishModelRound,
  modelRoundInputChars,
  moneyReservedMicro,
  paymentFeeCeilingMinor,
  planAgentLedgerReservation,
  reserveMandatedAct,
  reserveModelRound,
} from "./agent-reservation.js";

// as-vuf.2: learning writes carry runtime lineage (DATA-25)
export type {
  DefineDerivedRecordOptions,
  DerivedRecord,
  DerivedRemoval,
  DerivedRemover,
  DerivedType,
  DerivedTypeRegistration,
  LineageEntry,
  LineageRefusal,
  LineageStore,
  MemoryLineageStore,
} from "./lineage.js";
export {
  LEARNED_TAG,
  LEARNING_FAILURE_STATES,
  LINEAGE_FIELD_MAX_CHARS,
  LINEAGE_MAX_ENTRIES,
  UNNAMED_SOURCE_ID,
  createMemoryLineageStore,
  defineDerivedRecord,
  emptyLineage,
  flattenLineage,
  frozenLineage,
  learningRefused,
  lineageRefusal,
  recordLineage,
  removeDerived,
} from "./lineage.js";
// as-vuf.6: generated documents, HTML only (DATA-26)
export type {
  DocumentFileKind,
  DocumentFill,
  DocumentSlot,
  DocumentSlots,
  DocumentTemplate,
  DocumentTemplateDeclaration,
  EscapedFragment,
  GenerateArgs,
  GeneratedDocumentFiles,
  GeneratedDocuments,
  GeneratedDocumentsOptions,
  GeneratedFileInput,
  RecordedFill,
  RenderedHtml,
} from "./document-template.js";
export {
  AGENT_DRAFTED_LABEL,
  GENERATED_DOCUMENT_CONTENT_TYPE,
  SERVER_RENDERED_SCAN,
  defineDocumentTemplate,
  defineGeneratedDocuments,
  escapeElementText,
  html,
} from "./document-template.js";
export type { LineageRefusalCode } from "./errors.js";
export { LINEAGE_REFUSAL_STATUS, LearningRefused, isLineageRefusalCode } from "./errors.js";
// as-vuf.5: an erasure reaches everything derived (DATA-20a)
export type {
  DerivedErasureAdmission,
  DerivedErasureResult,
  DerivedTranscripts,
  EraseDerived,
  EraseDerivedOptions,
  ErasableLineageStore,
  NotWired,
} from "./lineage.js";
export { ERASE_DERIVED, defineEraseDerived } from "./lineage.js";
// as-68dj: agent interactions over A2UI 1.0 (MCP-34, MCP-35, DSN-30)
export * from "./interaction/index.js";
