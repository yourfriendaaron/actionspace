/**
 * Every check of the pack that is no lint rule or layer boundary, each its
 * module's descriptor with the rule IDs it holds: the same `enforces` a lint
 * rule carries in `meta.docs.enforces`. The enforcement table is generated
 * from the three. `checkRepository` runs every entry with a `run` on each app,
 * then every entry with a `runOnce` over the repository, in this order. A
 * check that is a tool of the repository and no function of the pack is
 * described here.
 */

import { appDeclarationsCheck, appsDeclaredCheck, sharedFilesNameNoAppCheck } from "./app-declarations.js";
import type { AppNamesOptions } from "./app-declarations.js";
import { agentAuthorityCheck, agentReadSetCheck, notAgentReachableCheck } from "./agent-authority.js";
import { attestationsCheck } from "./attestations.js";
import { auditCapsCheck } from "./audit-caps.js";
import { automaticGrantAddendaCheck } from "./automatic-grants.js";
import { auditDrainCheck } from "./audit-drain.js";
import type { AuditDrainOptions } from "./audit-drain.js";
import { buildHeadersCheck } from "./build-headers.js";
import { lintConfigCheck, suppressionsCheck } from "./bypass.js";
import type { Check, RepositoryAgentDefinition, RepositoryBaseOptions } from "./check.js";
import { consentNotAgentReachableCheck, contactKindsListedCheck, disclosureLabelCheck } from "./contact-checks.js";
import type { ContactKindView } from "./contact-checks.js";
import { derivedSourcesCheck, erasurePathsCheck, transcriptErasureCheck } from "./derived-erasure.js";
import { environmentManifestCheck } from "./environment-manifest.js";
import type { EnvironmentManifestInput } from "./environment-manifest.js";
import { faultInjectionCoverageCheck } from "./fault-injection-coverage.js";
import { grantSufficiencyCheck } from "./grant-sufficiency.js";
import { historyShapeCheck } from "./history-shape.js";
import { localOnlyGuardCalledCheck, localOnlyScriptsCheck } from "./local-only-scripts.js";
import type { LocalOnlyScriptsInput, RepositoryScriptsOptions } from "./local-only-scripts.js";
import { metricVisibilityCheck } from "./metric-visibility.js";
import { migrationsCheck } from "./migrations.js";
import type { MigrationOptions } from "./migrations.js";
import { moneyMovementCheck } from "./money-movement.js";
import { mustLogTestsCheck } from "./must-log.js";
import { unauthenticatedRoutesCheck } from "./non-capability-paths.js";
import { pageSpecAxeCheck, viewportMetaCheck } from "./page-checks.js";
import { pipelineOrderCheck } from "./pipeline-order.js";
import { cacheBreakpointFindingsCheck, prefixDeterminismFindingsCheck } from "./prompt-prefix.js";
import { compatibilityLevelCheck } from "./registry-delta/breaking.js";
import { auditRegistryDeltaReachCheck } from "./registry-delta/reach.js";
import { auditRegistryDeltaCheck } from "./registry-delta/report.js";
import { repositoryCheck } from "./repository-shape.js";
import { roleSplitCheck } from "./role-split.js";
import { roleSplitReachCheck } from "./role-split-reach.js";
import { rowLevelSecurityReachCheck } from "./row-level-security-reach.js";
import { screenshotRendererCheck } from "./screenshot-renderer.js";
import { rowLevelSecurityCheck } from "./row-level-security.js";
import { searchDeclarationsCheck } from "./search-declarations.js";
import { searchProjectionCheck } from "./search-projection.js";
import { severityFloorCheck } from "./severity.js";
import type { WarnFirstExempt } from "./severity.js";
import { signInJourneyCheck } from "./sign-in-journey.js";
import { compareSnapshotCheck } from "./snapshot.js";
import { dispatchReachCheck, sourceReachCheck, sourceReachExportsCheck } from "./source-reach.js";
import type { SourceReachOptions } from "./source-reach.js";
import type { RoleSplitOwn } from "./sql-model.js";
import { surfaceRecordCheck } from "./surface-record.js";
import type { SurfaceOmissionRecord } from "./surface-record.js";
import { toolNamesCheck } from "./tool-names.js";
import { visibilityOptionCheck } from "./visibility-option.js";
import {
  agentBaselineCheck,
  autoConfirmCheck,
  destructiveScriptsCheck,
  migrationsAppendOnlyCheck,
  supplyChainConfigCheck,
} from "./workflow-guards.js";

export type { Check } from "./check.js";

/** An app's options of `checkRepository`, under `apps.<name>`. */
export interface RepositoryAppOptions extends RoleSplitOwn {
  /** `auditTables`, `controlSchemas`, `relationshipTables` and `searchRuntimeRole` of `checkRoleSplit`, and `checkRowLevelSecurity`'s `tables` as `visibilityTables`. */
  roleSplit?: {
    auditTables?: readonly string[];
    controlSchemas?: readonly string[];
    relationshipTables?: readonly string[];
    searchRuntimeRole?: string;
    visibilityTables?: Readonly<Record<string, string>>;
  };
  /** `notOwed`, `factories`, `detectors` and the patterns of `checkSourceReach`. */
  reach?: Omit<SourceReachOptions, "files" | "snapshot">;
  /**
   * `notOwed`, `guardedIn`, `fixture`, `fixtureDirs` and `signals` of
   * `checkLocalOnlyScripts`. A path is relative to the app, as
   * `scripts/<path>`; a `guardedIn` module may sit anywhere in the app.
   */
  scripts?: Omit<LocalOnlyScriptsInput, "files">;
  /** The composition root and drain job paths of `checkAuditDrain`, relative to the app's `src/`. */
  auditDrain?: Omit<AuditDrainOptions, "files" | "app">;
  /** `tokenTables` and `userTable` of `checkMigrations`, where the app names either otherwise. */
  migrations?: Pick<MigrationOptions, "tokenTables" | "userTable">;
  /** `notOwed` of `checkSearchProjection`: each write whose search write the source walk cannot read, with its reason. */
  searchProjection?: { notOwed?: readonly { capability: string; reason: string }[] };
  /**
   * Every `searchResourceType()` declaration the app hands `defineSearch`, for
   * `checkSearchDeclarations`. Owed once the snapshot defines a search.
   */
  searchDeclarations?: readonly unknown[];
  /**
   * The surface omissions a package ships for the capabilities it declares,
   * for `checkSurfaceRecord`: an adopter's kernel app passes
   * `KERNEL_SURFACE_OMISSIONS` (`@yourfriendaaron/kernel/conformance`),
   * so the check holds each kernel capability's line in the README's surface
   * record to the package's letter and reason, the line `writeSurfaceRecord`
   * writes from the installed package, and the adopter writes rows only for
   * the capabilities it declares itself (`CAP-15`).
   */
  surfaceOmissions?: readonly SurfaceOmissionRecord[];
  /** `notOwed` of `checkPageSpecAxe`: a page spec, relative to the app, that owes no axe pass, with its reason. */
  pageSpecAxe?: { notOwed?: readonly { spec: string; reason: string }[] };
  /**
   * Every agent definition the app exports, as the capability package's
   * `AgentDefinition` holds it, for `checkAgentReadSet` and, with every other
   * app's, `checkDisclosureLabel` and `checkConsentNotAgentReachable`. Owed
   * once the snapshot shows an agent definition and lists a contact message
   * kind or registers `record_consent`; absent, the read set checked is the
   * resource types the snapshot shows.
   */
  agentDefinitions?: readonly RepositoryAgentDefinition[];
  /**
   * Every contact message kind the app declares with `defineContactKind`, for
   * `checkContactKindsListed` and `checkDisclosureLabel`. Owed once an agent
   * definition offers a capability listing one; absent, the kinds declared are
   * the ones the snapshot lists, each a kind `define()` accepted.
   */
  contactKinds?: readonly ContactKindView[];
}

/** The options of `checkRepository`: the repository-wide ones, and each app's under `apps`. */
export interface RepositoryOptions extends RepositoryBaseOptions {
  /** For `checkAttestations` and the restore record; the current date when absent. */
  today?: string | Date;
  /** The resolved ESLint config of a file, as `RepositoryBaseOptions.lintConfig` reads it. */
  lintConfig?: (file: string) => Promise<{ rules?: Record<string, unknown> } | undefined>;
  /**
   * The installed contracts version and the warn-first exempt list read from its
   * upgrade manifests (`warnFirstExempt`, `WF-19a`). A check whose name is an
   * exempt id below its `error` reports warnings and fails nothing.
   */
  warnFirst?: { installed: string; exempt: readonly WarnFirstExempt[] } | undefined;
  /** Per app, the scope sets a caller can hold together, for `checkToolNames` (`MCP-25`); absent, every scope is one set. */
  toolNameScopeSets?: Readonly<Record<string, readonly (readonly string[])[]>>;
  /** The kernel's audit envelope validator, for `checkAuditCaps`. */
  auditValidator?: (envelope: unknown) => boolean;
  /**
   * The automatic grants the kernel's composition passes to
   * `configureKernelIdentity`, the same imported list, for
   * `checkAutomaticGrantAddenda` (`AUTHZ-14`); `[]` where it declares none.
   * Owed once an app declares `kind: "kernel"`.
   */
  automaticGrants?: readonly unknown[];
  /** The committed environment manifests and the capability package's validator, for `checkEnvironmentManifest`. */
  environment?: EnvironmentManifestInput;
  /** Per-app options, keyed by directory name under `apps/`. */
  apps?: Readonly<Record<string, RepositoryAppOptions>>;
  /** For `checkSharedFilesNameNoApp`: each shared path that must name an app, with its reason (`ARCH-26`). */
  appNames?: AppNamesOptions;
  /** Extra directories of scripts, and their `notOwed`, `guardedIn` and `signals`; none when absent. */
  scripts?: RepositoryScriptsOptions;
  /** Read by `readRepository` alone: the base `auditRegistryDeltaReach` compares each app's snapshot with. */
  snapshotBase?: string | undefined;
}

/** The tools of the repository that hold a rule, each with the test file that proves it. */
const TOOLS: readonly Check[] = [
  {
    name: "check-docs",
    enforces: ["PLAN-01a"],
    description: "No Markdown file of the corpus is named as a handoff, session log, scratch or plan file, a listed domain document aside.",
    tool: { path: "packages/contracts/bin/check-docs.mjs", fixtures: "packages/contracts/test/check-docs.test.ts" },
  },
  {
    name: "model-probe",
    enforces: ["WF-25"],
    description: "A file outside the probe directory, a symlink or a file that does not name the key variable is refused before the key is read; runs past the session cap are refused; the key reaches one child and is redacted from its output.",
    tool: { path: "scripts/model-probe.mjs", fixtures: "packages/conformance/test/repo/model-probe.test.ts" },
  },
  {
    name: "eslint-hygiene",
    enforces: ["WF-35", "WF-36"],
    description: "A test that reads the real clock without faked timers, an injected clock or a `// real time:` reason is refused; so is a port read from a listen(0) probe that is then closed.",
    tool: { path: "packages/conformance/repo/eslint-hygiene.mjs", fixtures: "packages/conformance/test/repo/eslint-hygiene.test.ts" },
  },
];

export const CHECKS: readonly Check<RepositoryAppOptions, RepositoryOptions>[] = [
  repositoryCheck,
  compareSnapshotCheck,
  compatibilityLevelCheck,
  buildHeadersCheck,
  auditRegistryDeltaCheck,
  auditRegistryDeltaReachCheck,
  attestationsCheck,
  visibilityOptionCheck,
  metricVisibilityCheck,
  surfaceRecordCheck,
  toolNamesCheck,
  cacheBreakpointFindingsCheck,
  prefixDeterminismFindingsCheck,
  sourceReachCheck,
  sourceReachExportsCheck,
  dispatchReachCheck,
  contactKindsListedCheck,
  disclosureLabelCheck,
  consentNotAgentReachableCheck,
  moneyMovementCheck,
  agentAuthorityCheck,
  agentReadSetCheck,
  notAgentReachableCheck,
  faultInjectionCoverageCheck,
  historyShapeCheck,
  derivedSourcesCheck,
  erasurePathsCheck,
  transcriptErasureCheck,
  searchProjectionCheck,
  searchDeclarationsCheck,
  migrationsCheck,
  roleSplitCheck,
  roleSplitReachCheck,
  grantSufficiencyCheck,
  rowLevelSecurityCheck,
  rowLevelSecurityReachCheck,
  localOnlyScriptsCheck,
  localOnlyGuardCalledCheck,
  auditCapsCheck,
  automaticGrantAddendaCheck,
  mustLogTestsCheck,
  auditDrainCheck,
  pipelineOrderCheck,
  severityFloorCheck,
  suppressionsCheck,
  lintConfigCheck,
  autoConfirmCheck,
  supplyChainConfigCheck,
  environmentManifestCheck,
  appDeclarationsCheck,
  appsDeclaredCheck,
  sharedFilesNameNoAppCheck,
  ...TOOLS,
  destructiveScriptsCheck,
  agentBaselineCheck,
  unauthenticatedRoutesCheck,
  viewportMetaCheck,
  pageSpecAxeCheck,
  screenshotRendererCheck,
  signInJourneyCheck,
  migrationsAppendOnlyCheck,
];
