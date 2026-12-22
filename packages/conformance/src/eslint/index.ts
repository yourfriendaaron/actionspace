/**
 * The pack's lint plugin (`contracts/guides/enforcement.md`). Every rule
 * is `error` here: a warning is a finding nobody acts on; a justified disable is the
 * reviewed exception (enforcement.md, "Disables"). The one exception to error
 * is an adopter's: a rule a `goes_red` entry lists may sit at `warn` there until
 * the installed major reaches the entry's `error` (`WF-19a`, `checkSeverityFloor`).
 *
 * Some rules are inert until configured or until their paths exist:
 * `visibility-declared` needs a registered resource (SEC-11), interface rules a
 * UI, `no-cross-domain-import` a domain directory.
 *
 * `configs.exportTypes` is the stock rule
 * `@typescript-eslint/explicit-module-boundary-types` over TypeScript source.
 * Its plugin is this package's own dependency, so it resolves from here and a
 * consumer installs nothing for it.
 *
 * `configs.reactHooks` is React's `eslint-plugin-react-hooks` recommended set
 * at error over an app's `ui/` and the design system (`DSN-19`), the same way;
 * `reactHooksConfig(layout)` builds it for a tree whose `ui` layer moves.
 */

import tsPlugin from "@typescript-eslint/eslint-plugin";
import reactHooks from "eslint-plugin-react-hooks";
import { type LayoutOverride, layoutOf } from "./layout.js";
import { readWarnFirst } from "../warn-first.js";
import type { WarnFirst } from "../warn-first.js";
import { warnFirstIds } from "../severity.js";

import auditThroughLibrary from "./rules/audit-through-library.js";
import authFailureReasonFixed from "./rules/auth-failure-reason-fixed.js";
import capabilityDescriptorComplete from "./rules/capability-descriptor-complete.js";
import capabilityFilePath from "./rules/capability-file-path.js";
import confirmationStagesInbox from "./rules/confirmation-stages-inbox.js";
import connectorFailureLogged, { deadlineFailureLogged } from "./rules/connector-failure-logged.js";
import connectorYieldsNoSession from "./rules/connector-yields-no-session.js";
import cookieCarriesFlags from "./rules/cookie-carries-flags.js";
import fetchWithDeadline from "./rules/fetch-with-deadline.js";
import jobCarriesCorrelation from "./rules/job-carries-correlation.js";
import migrationsThroughRunner from "./rules/migrations-through-runner.js";
import noArbitraryStyleValue from "./rules/no-arbitrary-style-value.js";
import noAuthMockInTest from "./rules/no-auth-mock-in-test.js";
import noBareArrayResponse from "./rules/no-bare-array-response.js";
import noCarbonPrimitiveToken from "./rules/no-carbon-primitive-token.js";
import noConnectorInKernel from "./rules/no-connector-in-kernel.js";
import noConstructedContextValue from "./rules/no-constructed-context-value.js";
import noCrossAppImport from "./rules/no-cross-app-import.js";
import noCrossDomainImport from "./rules/no-cross-domain-import.js";
import noDelegatedTokenOutsideConnector from "./rules/no-delegated-token-outside-connector.js";
import noEffectFetch from "./rules/no-effect-fetch.js";
import noEmptyCatch from "./rules/no-empty-catch.js";
import noFixedWaitInTest from "./rules/no-fixed-wait-in-test.js";
import noForeignFrameworkIdiom from "./rules/no-foreign-framework-idiom.js";
import noHandBuiltEnvelope from "./rules/no-hand-built-envelope.js";
import noFrameworkImportBelowSurfaces from "./rules/no-framework-import-below-surfaces.js";
import noHandMountedSurface from "./rules/no-hand-mounted-surface.js";
import noIdentifierInUiText from "./rules/no-identifier-in-ui-text.js";
import noIdentitySdkOutsideKernel from "./rules/no-identity-sdk-outside-kernel.js";
import noInvokerInCapability from "./rules/no-invoker-in-capability.js";
import noJobDbAccess from "./rules/no-job-db-access.js";
import noLiteralManifestFacts from "./rules/no-literal-manifest-facts.js";
import noLiteralRegistryList from "./rules/no-literal-registry-list.js";
import noLogicInSurface from "./rules/no-logic-in-surface.js";
import noMultiAlgorithmValidator from "./rules/no-multi-algorithm-validator.js";
import noPlaywrightSleep from "./rules/no-playwright-sleep.js";
import noRafFocus from "./rules/no-raf-focus.js";
import noRawConsole from "./rules/no-raw-console.js";
import noRawEnv from "./rules/no-raw-env.js";
import noRawProblemDetail from "./rules/no-raw-problem-detail.js";
import noRawSecurityHeader from "./rules/no-raw-security-header.js";
import noResidentRuntime from "./rules/no-resident-runtime.js";
import noRoleGate, { nestedRoleGate } from "./rules/no-role-gate.js";
import noSecretLogging, { optionalSecretLogging } from "./rules/no-secret-logging.js";
import noSqlInterpolation, { nestedSqlInterpolation } from "./rules/no-sql-interpolation.js";
import noSurfaceDbAccess from "./rules/no-surface-db-access.js";
import noUnsanitizedHtml from "./rules/no-unsanitized-html.js";
import noUntrustedNoteRender from "./rules/no-untrusted-note-render.js";
import noUnverifiedJwt, { renamedUnverifiedJwt } from "./rules/no-unverified-jwt.js";
import noVendorCallOutsideConnector from "./rules/no-vendor-call-outside-connector.js";
import noZonelessTimeFormat from "./rules/no-zoneless-time-format.js";
import objectKeyFromGenerator from "./rules/object-key-from-generator.js";
import pagePagination from "./rules/page-pagination.js";
import requireDisableReason from "./rules/require-disable-reason.js";
import requireLogInFallbackCatch from "./rules/require-log-in-fallback-catch.js";
import requireNoindex from "./rules/require-noindex.js";
import visibilityDeclared from "./rules/visibility-declared.js";

export const PLUGIN_NAMESPACE = "actionspace";

/** The `allow` option of `no-hand-mounted-surface`, read from an app's `README.md`. */
export { nonCapabilityPaths } from "../non-capability-paths.js";

export const rules = {
  "audit-through-library": auditThroughLibrary,
  "auth-failure-reason-fixed": authFailureReasonFixed,
  "capability-descriptor-complete": capabilityDescriptorComplete,
  "capability-file-path": capabilityFilePath,
  "confirmation-stages-inbox": confirmationStagesInbox,
  "connector-failure-logged": connectorFailureLogged,
  "connector-failure-logged-deadline": deadlineFailureLogged,
  "connector-yields-no-session": connectorYieldsNoSession,
  "cookie-carries-flags": cookieCarriesFlags,
  "fetch-with-deadline": fetchWithDeadline,
  "job-carries-correlation": jobCarriesCorrelation,
  "migrations-through-runner": migrationsThroughRunner,
  "no-arbitrary-style-value": noArbitraryStyleValue,
  "no-auth-mock-in-test": noAuthMockInTest,
  "no-bare-array-response": noBareArrayResponse,
  "no-carbon-primitive-token": noCarbonPrimitiveToken,
  "no-connector-in-kernel": noConnectorInKernel,
  "no-constructed-context-value": noConstructedContextValue,
  "no-cross-app-import": noCrossAppImport,
  "no-cross-domain-import": noCrossDomainImport,
  "no-delegated-token-outside-connector": noDelegatedTokenOutsideConnector,
  "no-effect-fetch": noEffectFetch,
  "no-empty-catch": noEmptyCatch,
  "no-fixed-wait-in-test": noFixedWaitInTest,
  "no-foreign-framework-idiom": noForeignFrameworkIdiom,
  "no-framework-import-below-surfaces": noFrameworkImportBelowSurfaces,
  "no-hand-mounted-surface": noHandMountedSurface,
  "no-hand-built-envelope": noHandBuiltEnvelope,
  "no-identifier-in-ui-text": noIdentifierInUiText,
  "no-identity-sdk-outside-kernel": noIdentitySdkOutsideKernel,
  "no-invoker-in-capability": noInvokerInCapability,
  "no-job-db-access": noJobDbAccess,
  "no-literal-manifest-facts": noLiteralManifestFacts,
  "no-literal-registry-list": noLiteralRegistryList,
  "no-logic-in-surface": noLogicInSurface,
  "no-multi-algorithm-validator": noMultiAlgorithmValidator,
  "no-playwright-sleep": noPlaywrightSleep,
  "no-raf-focus": noRafFocus,
  "no-raw-console": noRawConsole,
  "no-raw-env": noRawEnv,
  "no-raw-problem-detail": noRawProblemDetail,
  "no-raw-security-header": noRawSecurityHeader,
  "no-resident-runtime": noResidentRuntime,
  "no-role-gate": noRoleGate,
  "no-role-gate-nested": nestedRoleGate,
  "no-secret-logging": noSecretLogging,
  "no-secret-logging-optional": optionalSecretLogging,
  "no-sql-interpolation": noSqlInterpolation,
  "no-sql-interpolation-nested": nestedSqlInterpolation,
  "no-surface-db-access": noSurfaceDbAccess,
  "no-unsanitized-html": noUnsanitizedHtml,
  "no-untrusted-note-render": noUntrustedNoteRender,
  "no-unverified-jwt": noUnverifiedJwt,
  "no-unverified-jwt-renamed": renamedUnverifiedJwt,
  "no-vendor-call-outside-connector": noVendorCallOutsideConnector,
  "no-zoneless-time-format": noZonelessTimeFormat,
  "object-key-from-generator": objectKeyFromGenerator,
  "page-pagination": pagePagination,
  "require-disable-reason": requireDisableReason,
  "require-log-in-fallback-catch": requireLogInFallbackCatch,
  "require-noindex": requireNoindex,
  "visibility-declared": visibilityDeclared,
} as const;

export type RuleName = keyof typeof rules;

const plugin = {
  meta: { name: "@yourfriendaaron/conformance", version: "0.0.0" },
  rules,
  configs: {} as Record<string, unknown>,
};

/**
 * A rule is `error`, except one a `goes_red` entry lists while the installed
 * contracts version is below that entry's `error` (`WF-19a`): `warn`.
 * `warnFirst` is read from the installed contracts package; none found keeps
 * every rule at error.
 */
export function severityFor(key: string, warnFirst: WarnFirst | undefined): "error" | "warn" {
  return warnFirst !== undefined && warnFirstIds(warnFirst.installed, warnFirst.exempt).has(key) ? "warn" : "error";
}

/** The `recommended` flat config under `warnFirst`; `configs.recommended` reads it from the working directory. */
export function recommendedConfig(warnFirst: WarnFirst | undefined): Record<string, unknown> {
  return {
    name: "actionspace/recommended",
    plugins: { [PLUGIN_NAMESPACE]: plugin },
    rules: Object.fromEntries(
      Object.keys(rules).map((name) => [`${PLUGIN_NAMESPACE}/${name}`, severityFor(`${PLUGIN_NAMESPACE}/${name}`, warnFirst)]),
    ),
  };
}

const warnFirstHere = readWarnFirst(process.cwd());

plugin.configs["recommended"] = recommendedConfig(warnFirstHere);

export const EXPORT_TYPES_RULE = "@typescript-eslint/explicit-module-boundary-types";

// TypeScript only: the rule over a `.js` file reports types that file cannot
// carry. Tests, stories and fixtures are not a module boundary anyone imports.
plugin.configs["exportTypes"] = {
  name: "actionspace/export-types",
  files: ["**/*.ts", "**/*.mts", "**/*.cts", "**/*.tsx"],
  ignores: ["**/test/**", "**/*.test.*", "**/*.stories.*", "**/*.d.ts"],
  plugins: { "@typescript-eslint": tsPlugin },
  rules: { [EXPORT_TYPES_RULE]: "error" },
};

/**
 * The browser code the hook rules read: the `ui` layer of `layout`, the
 * `settings.actionspace.layout` the browser rules read, and the design system.
 */
export function reactHooksFiles(layout?: LayoutOverride): string[] {
  const ui = layoutOf(layout).layers.ui;
  return [`**/${ui}/**/*.ts`, `**/${ui}/**/*.tsx`, "**/design-system/**/*.ts", "**/design-system/**/*.tsx"];
}

/** The hook rules' files under the default layout. */
export const REACT_HOOKS_FILES = reactHooksFiles();

/**
 * `DSN-19`: React's own hook rules, its `flat.recommended` set, every one at
 * error (a warning is a finding nobody acts on). `rules-of-hooks` keeps a
 * hook's state attached to its field; `exhaustive-deps` keeps a memoized
 * value from going stale, and with it the identity a field store and a
 * memoized context value rest on. A tree whose layout moves the `ui` layer
 * passes the same object as its `settings.actionspace.layout`.
 */
export function reactHooksConfig(layout?: LayoutOverride, warnFirst: WarnFirst | undefined = warnFirstHere): Record<string, unknown> {
  return {
    name: "actionspace/react-hooks",
    files: reactHooksFiles(layout),
    plugins: { "react-hooks": reactHooks },
    rules: Object.fromEntries(Object.keys(reactHooks.configs.flat.recommended.rules).map((name) => [name, severityFor(name, warnFirst)])),
  };
}

plugin.configs["reactHooks"] = reactHooksConfig();

export default plugin;
