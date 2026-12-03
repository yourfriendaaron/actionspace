/**
 * `@yourfriendaaron/dev-stack`: the development-only parts of the local real
 * stack (`contracts/guides/environments.md` "The local real stack"). A development dependency of
 * an adopter, so nothing here reaches a production bundle.
 */

export {
  DEFAULT_STAND_IN_EMAIL_DOMAIN,
  STAND_IN_REFUSALS,
  StandInRefused,
  assertStandInAllowed,
  standInIdentities,
} from "./identity-provider/config.js";
export type {
  StandInIdentity,
  StandInRefusalReason,
} from "./identity-provider/config.js";
export {
  STAND_IN_ACR,
  STAND_IN_AUTHORIZE_REFUSALS,
  STAND_IN_LIFETIME_SECONDS,
  STAND_IN_LOOPBACK_HOST,
  STAND_IN_PATHS,
  STAND_IN_PROTOCOL_CLAIMS,
  STAND_IN_SIGNING_ALGORITHM,
  STAND_IN_TOKEN_REFUSALS,
  startStandInIdentityProvider,
} from "./surfaces/stand-in-identity-provider.js";
export type {
  StandInAuthorizeRefusal,
  StandInEvent,
  StandInIdentityProvider,
  StandInIdentityProviderOptions,
  StandInTokenRefusal,
} from "./surfaces/stand-in-identity-provider.js";
export {
  InMemorySeedPort,
  SEED_REFUSALS,
  SeedRefused,
  runSeed,
} from "./seed/seed.js";
export type {
  SeedChange,
  SeedEnsured,
  SeedPort,
  SeedRecord,
  SeedRefusalReason,
  SeedSummary,
} from "./seed/seed.js";
export {
  LOCAL_ONLY_REFUSALS,
  LOOPBACK_HOSTS,
  LocalOnlyRefused,
  NO_DATABASE,
  assertLocalOnly,
} from "./seed/local-only.js";
export type { LocalOnlyRefusalReason, LocalOnlyTarget } from "./seed/local-only.js";
export { DEV_COMMAND_NAME_SHAPE, DevChildSpawnFailed, DevProbeCertificateUnreadable } from "./cli/children.js";
export type { DevReadinessProbe, DevStartCommand } from "./cli/children.js";
export {
  DEV_UP_FAILURES,
  DEV_UP_RESERVED_NAMES,
  DEV_UP_STOP_GRACE_MS,
  DEV_UP_STOP_SIGNALS,
  DevUpFailed,
  devUp,
} from "./cli/dev-up.js";
export type {
  DevSeedPort,
  DevStack,
  DevStackExit,
  DevStackPiece,
  DevUpFailure,
  DevUpOptions,
  DevUpSignals,
  DevUpStandIn,
  DevUpStopSignal,
} from "./cli/dev-up.js";
export {
  DEV_STACK_DEFAULT_MODULE,
  DEV_STACK_EXIT,
  DEV_STACK_USAGE,
  runDevStackCli,
} from "./cli/main.js";
export type { DevStackCliContext } from "./cli/main.js";
export {
  SCHEDULE_REFUSALS,
  ScheduleRefused,
  envParity,
  runSchedules,
  schedulePlan,
} from "./schedules.js";
export type {
  EnvBinding,
  EnvDeclaration,
  EnvParityDifference,
  EnvParityDifferenceKind,
  EnvParityInput,
  ScheduleRefusalReason,
  ScheduleRun,
  ScheduledJob,
  SchedulePlanEntry,
} from "./schedules.js";
export { TEMPORAL_DEV_SERVER_NAME, temporalDevServerCommand } from "./temporal.js";
export type { TemporalDevServerOptions } from "./temporal.js";
export { appStackCommands } from "./app-stacks.js";
export type { AppStack, DevStackApp } from "./app-stacks.js";
