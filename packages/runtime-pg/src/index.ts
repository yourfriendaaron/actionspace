/**
 * The PostgreSQL side every app shares (`ARCH-10`): port implementations, the
 * control-table migration, their grants, the migration runner, and the search
 * domain's migration template, grants, `project`, ranked read and embedding
 * fill (`DATA-01`), the notifications domain's migration template, grants,
 * staging call, preferences, status read, erasure and prune (`NTF-03`), a
 * domain's files table template, state queries and prune (`DATA-23`), the
 * app's change-mark table template, store, grants and prune (`DATA-14`), a
 * cloud agent's held-effect table template, store and grants (as-fsy.11), its agent-lease
 * table template, store and grants (`CAP-32`), the
 * transactions and enclosing savepoints a unit of work runs on, and the
 * catalog description a baseline is adopted against (`DATA-03`).
 * No driver is named: connections arrive as factories over `Queryable`.
 *
 * Each app writes its own `FreezeStore` (kernel REST, `AUTHZ-08`),
 * `RelationStore` (app relation tables, `AUTHZ-11`) and `EffectsPort`
 * (`DATA-14`).
 */

export { createPgAuditOutbox, createPgAuditOutboxReader, drainAuditOutboxToKernel, settleQuarantinedAuditRows } from "./audit-outbox.js";
export type {
  AuditRedriveReport,
  AuditSettleOptions,
  AuditSettleReport,
  KernelAuditDrainOptions,
  KernelAuditDrainReport,
  PgAuditOutboxConfig,
  PgAuditOutboxReader,
  QuarantinedAuditRow,
} from "./audit-outbox.js";
export {
  assertSchemaObjects,
  compareSchemaObjects,
  describeSchemaObjects,
} from "./baseline.js";
export type { SchemaColumn, SchemaConstraint, SchemaIndex, SchemaObjects, SchemaTable } from "./baseline.js";
export {
  AGENT_TASKS_MIGRATION_TEMPLATE,
  AGENT_TASKS_SCHEMA,
  AGENT_TASKS_TABLES,
  AGENT_TASKS_VIEWERS_MIGRATION_TEMPLATE,
  AGENT_TRIGGERS_TIMER_MIGRATION_TEMPLATE,
  agentTasksTableGrants,
  agentTasksTables,
  createPgAgentTaskStore,
  createPgAgentTimerStore,
  createPgAgentTriggerStore,
  renderAgentTasksMigration,
  renderAgentTasksViewersMigration,
  renderAgentTriggersTimerMigration,
} from "./agent-tasks.js";
export type {
  AgentReadSetEntry,
  AgentTimerKey,
  AgentTimerRow,
  PgAgentTimerStore,
  AgentTranscriptKind,
  AgentTranscriptRow,
  PgAgentTranscriptStore,
  AgentTasksMigrationOptions,
  AgentTasksTableRoles,
  AgentTasksTables,
  AgentTriggerRow,
  AgentTriggerSource,
  PgAgentTasksConfig,
  PgAgentTriggerConfig,
  PgAgentTriggerStore,
} from "./agent-tasks.js";
export { createPgBudgetLedger, MICRO_UNITS_PER_MINOR_UNIT, pruneBudgetSpend, utcDay } from "./budget-ledger.js";
export type { BudgetSpendRetention, PgBudgetLedgerConfig } from "./budget-ledger.js";
export type { SpendFeedReport, SpendFeedTables } from "./spend-feed.js";
export {
  CHANGE_MARK_RETENTION_HOURS,
  CHANGE_MARKS_MIGRATION_TEMPLATE,
  CHANGE_MARKS_SCHEMA,
  CHANGE_MARK_TABLES,
  changeMarksTables,
  createPgChangeMarks,
  pruneChangeMarks,
  renderChangeMarksMigration,
} from "./change-marks.js";
export type {
  ChangeMarksMigrationOptions,
  ChangeMarksTables,
  PgChangeMarksConfig,
  PruneChangeMarksConfig,
} from "./change-marks.js";
export {
  createPgStoredFiles,
  deleteStoredObjects,
  FILENAME_MAX_CHARS,
  FILES_MIGRATION_TEMPLATE,
  filesTable,
  renderFilesMigration,
  RESERVE_WINDOW_SECONDS,
  STORED_FILE_PRUNE,
  STORED_FILE_STATES,
} from "./files.js";
export type {
  ConfirmInput,
  FilesMigrationOptions,
  FilesPruneOptions,
  FilesPruneReport,
  GoverningRecord,
  ListFilesOptions,
  PgStoredFiles,
  PgStoredFilesConfig,
  ReserveInput,
  StoredFile,
  StoredFileState,
  StoredFileTarget,
} from "./files.js";
export {
  changeMarksTableGrants,
  controlTableGrants,
  filesTableGrants,
  interactionsTableGrants,
  notificationTableGrants,
  searchTableGrants,
  uploadTicketsTableGrants,
} from "./grants.js";
export type {
  ChangeMarkTableRoles,
  ControlTableRoles,
  ControlTables,
  FilesTableRoles,
  InteractionsTableRoles,
  NotificationTableRoles,
  SearchDomainRole,
  SearchTableRoles,
  UploadTicketsTableRoles,
} from "./grants.js";
export {
  UPLOAD_TICKETS_MIGRATION_TEMPLATE,
  createPgUploadTickets,
  renderUploadTicketsMigration,
  uploadTicketsTable,
} from "./upload-tickets.js";
export type { PgUploadTicketsConfig, UploadTicketsMigrationOptions } from "./upload-tickets.js";
export {
  INTERACTIONS_MIGRATION_TEMPLATE,
  createPgInteractions,
  interactionsTable,
  renderInteractionsMigration,
} from "./interactions.js";
export type { InteractionsMigrationOptions, PgInteractionsConfig } from "./interactions.js";
export { assertIdentifier, assertTableName, IDENTIFIER } from "./identifier.js";
export { createPgIdempotencyStore, IdempotencyClaimLost, pruneIdempotencyKeys } from "./idempotency.js";
export type { IdempotencyConfig, PruneIdempotencyConfig } from "./idempotency.js";
export {
  createPgNotificationDrainStore,
  listQuarantinedNotifications,
  redriveQuarantinedNotifications,
} from "./notification-drain.js";
export type {
  NotificationRedriveReport,
  PgNotificationDrainConfig,
  QuarantinedNotification,
} from "./notification-drain.js";
export {
  createPgNotificationPreferences,
  createPgNotificationStaging,
  createPgNotificationStatus,
  eraseNotificationSubject,
  NOTIFICATION_FINAL_STATUSES,
  NOTIFICATION_PREFERENCES_POLICY_TEMPLATE,
  NOTIFICATION_RETENTION_DAYS,
  NOTIFICATION_STATUSES,
  NOTIFICATIONS_ENVELOPE_MIGRATION_TEMPLATE,
  NOTIFICATIONS_MIGRATION_TEMPLATE,
  NOTIFICATIONS_TABLES,
  notificationsTables,
  pruneNotifications,
  renderNotificationPreferencesPolicyMigration,
  renderNotificationsEnvelopeMigration,
  renderNotificationsMigration,
} from "./notifications.js";
export type {
  NotificationErasure,
  NotificationPreference,
  NotificationPreferencesPolicyOptions,
  NotificationsMigrationOptions,
  NotificationStatus,
  NotificationStatusRow,
  NotificationsTables,
  PgNotificationPreferences,
  PgNotificationsConfig,
  PgNotificationStatus,
  PreferenceCaller,
  PruneNotificationsConfig,
} from "./notifications.js";
export { DEFAULT_PRUNE_BATCH_SIZE, DEFAULT_PRUNE_MAX_ROWS } from "./prune.js";
export type { PruneBatchOptions } from "./prune.js";
export { createLogger, DEFAULT_LOG_BOUND, SENSITIVE_KEY } from "./logger.js";
export type { LoggerConfig } from "./logger.js";
export { runMain, STOP_SIGNALS } from "./process.js";
export type { ProcessLike, RunMainOptions } from "./process.js";
export {
  applyMigrations,
  applyRoleSplit,
  checksumOf,
  DEFAULT_LOCK_TIMEOUT_MS,
  isRoleCreatedElsewhere,
  MigrationError,
  needsNoTransaction,
  NO_TRANSACTION_MARKER,
  readMigrations,
  readRoleSplit,
  ROLE_SPLIT_FILE,
  roleCreatedBy,
  roleExists,
  splitOnBreakpoints,
  splitOnSemicolons,
} from "./migrate.js";
export type { BaselineAdoption, MigrateOptions, MigrateReport, MigrationFile, RoleSplitOptions, RoleSplitStatements } from "./migrate.js";
export {
  assertRateLimitGrammar,
  createPgRateLimiter,
  parseLimit,
  pruneRateLimitAdmits,
} from "./rate-limiter.js";
export type { ParsedLimit, RateLimiterConfig } from "./rate-limiter.js";
export {
  createPgSearchProjection,
  MAX_EMBEDDING_WIDTH,
  MAX_INDEXED_EMBEDDING_WIDTH,
  MAX_INDEXED_WIDTH,
  renderSearchMigration,
  renderVectorIndex,
  renderVectorIndexSwitch,
  SEARCH_MIGRATION_TEMPLATE,
  searchTables,
  VECTOR_INDEX_NAME,
} from "./search.js";
export type {
  PgSearchProjection,
  PgSearchProjectionConfig,
  SearchMigrationOptions,
  SearchProjection,
  SearchRecord,
  SharedKey,
  VectorIndexKind,
  VectorIndexOptions,
  VectorIndexSwitch,
  VectorIndexSwitchOptions,
} from "./search.js";
export { METRIC_QUERY_STATEMENT_TIMEOUT_MS, queryMetric } from "./metric-query.js";
export type { MetricAggregate, MetricQuery, MetricVisibility } from "./metric-query.js";
export {
  createPgMetricSubscriptions,
  eraseMetricSubscriptionSubject,
  METRIC_SUBSCRIPTION_OWNER_COLUMN,
  METRIC_SUBSCRIPTIONS_MIGRATION_TEMPLATE,
  METRIC_SUBSCRIPTIONS_UUIDV7_MIGRATION_TEMPLATE,
  METRIC_SUBSCRIPTIONS_TABLES,
  metricSubscriptionsTables,
  readDueMetricSubscriptions,
  renderMetricSubscriptionsMigration,
  renderMetricSubscriptionsUuidv7Migration,
} from "./metric-subscriptions.js";
export type {
  DueMetricSubscription,
  MetricSubscriptionsMigrationOptions,
  MetricSubscriptionsTables,
  PgMetricSubscriptionsConfig,
} from "./metric-subscriptions.js";
export { createPgEmbeddingFill } from "./search-fill.js";
export type { EmbeddedEntry, EmbeddingFillPort, PgEmbeddingFill, PgEmbeddingFillConfig, UnembeddedEntry } from "./search-fill.js";
export {
  createPgSearch,
  DEFAULT_BINARY_CANDIDATES,
  DEFAULT_RANK_CONSTANT,
  DEFAULT_RECENCY_HALF_LIFE_DAYS,
  DEFAULT_VECTOR_LEG_WEIGHT,
  KEYWORD_TIER,
  keywordLeg,
  MAX_BINARY_CANDIDATES,
  SEARCH_CANDIDATE_CEILING,
  SHARED_KEY_MATCH,
  TITLE_SUBSTRING_MIN_LENGTH,
  VECTOR_SCAN_SETTINGS,
  vectorLeg,
  vectorScanSettings,
} from "./search-query.js";
export type {
  EmbeddingDistance,
  KeywordLegOptions,
  OrderedLegSql,
  PgSearch,
  PgSearchConfig,
  RankingLeg,
  RankingLegInput,
  RankingLegSql,
  ReRankedLegSql,
  ScoredLegSql,
  SearchCaller,
  SearchEmbedding,
  SearchInput,
  VectorLegOptions,
  SearchItem,
  SearchPage,
  SearchReadableType,
  SearchVisibility,
} from "./search-query.js";
export { budgetSpendMicroTable, clockOf, RUNTIME_PG_MIGRATIONS, RUNTIME_PG_TABLES, SEARCH_TABLES } from "./types.js";
export type { Queryable, RuntimePgConfig, RuntimePgConnection, RuntimePgTables, SearchRelationship, SearchSubjectType, SearchTables } from "./types.js";
export { beginTransaction, connectionsOf, enclosedIn, inTransaction } from "./transaction.js";
export type { HeldConnection, PgDatabase, PgTransaction } from "./transaction.js";
export { createPgDomainHandles, FirstStatementInFlight, forwardGroup, pgBeforeFirstStatement, pgHandleOf, pgOneTransaction } from "./unit-of-work.js";
export type { PgDomainHandles, PgDomainHandlesConfig, PgUnitArgs } from "./unit-of-work.js";
export { guardPool, isPoolExhausted, openConnection, POOL_WAIT_TIMEOUT_MESSAGE, poolExhausted, SERVER_FULL_SQLSTATE } from "./pool.js";
// A job's lease per subject (ARCH-22l) and a quota check's subject lock (DATA-27)
export { claimSubject, jobSubjectLeaseGrants, SWEEP_LIMIT } from "./job-claim.js";
export type { ClaimSubjectArgs, SubjectRelease } from "./job-claim.js";
// The effects port's intent rows (DATA-14, CAP-35)
export { createPgEffectIntents, effectIntentGrants, eraseEffectIntents, pruneEffectIntents } from "./effect-intents.js";
export type { EffectIntentErasureTarget, EffectIntentRoles, PgEffectIntents, PgEffectIntentsConfig } from "./effect-intents.js";
export { lockSubject } from "./subject-lock.js";
export type { SubjectLockKey } from "./subject-lock.js";
export { createPgVisibilitySession, OWNER_POLICY_TEMPLATE, renderOwnerPolicy } from "./visibility-session.js";
export type { OwnerPolicyOptions, PgVisibilitySessionConfig } from "./visibility-session.js";
export {
  createPgHeldEffectStore,
  HELD_EFFECTS_MIGRATION_TEMPLATE,
  HELD_EFFECTS_SCHEMA,
  HELD_EFFECTS_TABLES,
  heldEffectsTableGrants,
  heldEffectsTables,
  renderHeldEffectsMigration,
} from "./held-effects.js";
export type { HeldEffectsMigrationOptions, HeldEffectsTables, HeldEffectTableRoles, PgHeldEffectStoreConfig } from "./held-effects.js";
// The money records (CAP-34): payees, collections, payments, refunds and payouts
export {
  createPgMoneyStore,
  PAYMENTS_MIGRATION_TEMPLATE,
  PAYMENTS_SCHEMA,
  PAYMENTS_TABLES,
  paymentsTableGrants,
  paymentsTables,
  renderPaymentsMigration,
} from "./payments.js";
export type { PaymentsMigrationOptions, PaymentsTableRoles, PaymentsTables, PgMoneyStoreConfig } from "./payments.js";
export {
  AGENT_LEASES_MIGRATION_TEMPLATE,
  AGENT_LEASES_SCHEMA,
  AGENT_LEASES_TABLES,
  agentLeasesTableGrants,
  agentLeasesTables,
  createPgAgentLeaseStore,
  renderAgentLeasesMigration,
} from "./agent-leases.js";
export type { AgentLeasesMigrationOptions, AgentLeasesTables, AgentLeaseTableRoles, PgAgentLeaseStoreConfig } from "./agent-leases.js";
// The contacts domain (CNT-01, CNT-04) and its contact messages, the first PostgreSQL EffectsPort (CNT-06)
export {
  CONTACTS_MIGRATION_TEMPLATE,
  CONTACTS_SCHEMA,
  CONTACTS_TABLES,
  contactsTableGrants,
  contactsTables,
  createPgContacts,
  renderContactsMigration,
} from "./contacts.js";
export type { ContactsMigrationOptions, ContactsTableRoles, ContactsTables, PgContactsConfig } from "./contacts.js";
export {
  CONTACT_MESSAGES_MIGRATION_TEMPLATE,
  CONTACT_MESSAGES_TABLES,
  contactMessagesTableGrants,
  contactMessagesTables,
  createPgContactDrainStore,
  createPgContactMessageStore,
  createPgContactMessages,
  pruneContactMessages,
  renderContactMessagesMigration,
} from "./contact-messages.js";
export type {
  ContactMessagesTables,
  PgContactDrainStoreConfig,
  PgContactMessageStoreConfig,
  PgContactMessages,
  PgContactMessagesConfig,
  PruneContactMessagesConfig,
} from "./contact-messages.js";
// as-vuf.2: a domain's lineage table (DATA-25)
export {
  LINEAGE_MIGRATION_TEMPLATE,
  createPgDerivedLineageReader,
  createPgLineageStore,
  lineageReaderFunction,
  lineageReaderGrants,
  lineageTable,
  lineageTableGrants,
  renderLineageMigration,
} from "./lineage.js";
export type { LineageDerivedTable, LineageMigrationOptions, LineageTableRoles, PgDerivedLineageReaderConfig, PgLineageStoreConfig } from "./lineage.js";
// as-vuf.5: the derived erasure's admission and the transcript store's erasure (DATA-20a)
export { ERASED_DERIVED_SETTING, ERASED_SOURCES_SETTING, LINEAGE_DERIVED_ERASURE_TEMPLATE } from "./lineage.js";
export { createPgTranscriptErasure } from "./agent-tasks.js";
export type { PgTranscriptErasureConfig } from "./agent-tasks.js";
// as-cxl.5: the live view's read of one agent task
export { createPgAgentTaskRelations, createPgAgentTaskView } from "./agent-task-view.js";
export type { PgAgentTaskRelationsConfig, PgAgentTaskViewConfig, PgAgentTaskViewRecord } from "./agent-task-view.js";
