/**
 * Runs the boot validator over the committed environment manifests
 * (`WF-21b`), so a manifest the kernel would refuse fails in `ci` first.
 *
 * The validator is `validateEnvironmentManifest` of
 * `@yourfriendaaron/capability`, handed in with `environmentManifestHostnames`:
 * this pack does not depend on that package. The refusals are that
 * validator's, proved by its own tests
 * (`packages/capability/test/environment-manifest.test.ts`); this check holds
 * a repository to them. Each finding names the manifest, the field and the
 * finding, never the value, and cites the rule the finding breaks: a client
 * list that is not closed (`MCP-21a`), a resource that is not `https`
 * (`MCP-16a`), an issuer or base URL that is not an `https` origin or a base
 * URL two apps share (`JWT-18a`), a departure that names nothing (`WF-21c`),
 * and every other refusal (`WF-21a`).
 *
 * The validator handed in is first run over one manifest with a wildcard
 * client id and an `http` issuer; one that reports neither is no validator,
 * and nothing is read through it.
 *
 * The production hostnames a non-production manifest is read against are the
 * hostnames of every handed-in manifest whose `environment` is `production`.
 * A manifest that still holds a placeholder is left out, as `WF-21b` says,
 * and the report names it; the loader refuses it at boot.
 *
 * Not read: a manifest that is not handed in, whether the values handed in
 * are the ones the boot loads, and whether the kernel calls the loader before
 * it listens.
 */

import type { Check } from "./check.js";
import { cite } from "./cite.js";

/** One recorded departure, as the capability package's `EnvironmentManifestDeparture`. */
export interface CommittedManifestDeparture {
  field: string;
  value: string;
  deviation: string;
}

/** A finding of the validator, as the capability package's `EnvironmentManifestFinding`. */
export interface CommittedManifestDefect {
  finding: string;
  field: string;
  message: string;
}

export interface CommittedManifest {
  /** Where the repository commits it, as `config/environments.ts#production`. */
  file: string;
  /** The value the typed configuration accessor returns for it. */
  manifest: unknown;
  /** The departures the boot hands the loader with it. */
  departures?: readonly CommittedManifestDeparture[];
}

export interface EnvironmentManifestInput {
  manifests: readonly CommittedManifest[];
  /** `validateEnvironmentManifest` of `@yourfriendaaron/capability`. */
  validate: (
    manifest: unknown,
    context: { productionHostnames: readonly string[]; departures?: readonly CommittedManifestDeparture[] | undefined },
  ) => readonly CommittedManifestDefect[];
  /** `environmentManifestHostnames` of `@yourfriendaaron/capability`. */
  hostnames: (manifest: never) => readonly string[];
}

export interface EnvironmentManifestCheckFinding {
  file: string;
  /** The validator's finding name, or `not_checked` where the check could not run. */
  finding: string;
  field: string;
  rule: string;
  /** `[rule]`. */
  rules: string[];
  message: string;
}

export interface EnvironmentManifestVerdict {
  ok: boolean;
  findings: EnvironmentManifestCheckFinding[];
  /** The manifests left out because they hold a placeholder. */
  placeholders: string[];
  report: string;
}

const CLIENT_FIELD = /^clients\[\d+\]\.(?:id|redirect_uris\[\d+\])$|^identity_provider\.relying_party\.client_id$/;

/** The rule a validator finding breaks. */
function ruleOf(defect: CommittedManifestDefect): string {
  if (defect.finding === "not_https") return defect.field.startsWith("resources[") ? "MCP-16a" : "JWT-18a";
  if (defect.finding === "not_origin") return "JWT-18a";
  if (defect.finding === "duplicate" && /^apps\[\d+\]\.base_url$/.test(defect.field)) return "JWT-18a";
  if (defect.finding === "departure_unmatched") return "WF-21c";
  if (["wildcard", "pattern", "duplicate"].includes(defect.finding) && CLIENT_FIELD.test(defect.field)) return "MCP-21a";
  return "WF-21a";
}

const environmentOf = (manifest: unknown): unknown =>
  typeof manifest === "object" && manifest !== null ? (manifest as { environment?: unknown }).environment : undefined;

/** A manifest of the right shape with two defects every validator of the contract reports. */
const PROBE = {
  environment: "production",
  issuer: "http://kernel.probe.example.com",
  apps: [{ name: "probe", base_url: "https://probe.example.com" }],
  resources: ["https://probe.example.com"],
  clients: [{ id: "*", kind: "app", redirect_uris: ["https://probe.example.com/callback"] }],
  hostnames: ["probe.example.com"],
  identity_provider: { kind: "tenant", tenant: "probe", relying_party: { client_id: "probe", redirect_uri: "https://kernel.probe.example.com/callback" } },
  secrets: [],
};
const PROBE_DEFECTS: readonly (readonly [string, string])[] = [
  ["wildcard", "clients[0].id"],
  ["not_https", "issuer"],
];

/** Whether the validator handed in refuses the probe's two defects. */
function validates(validate: EnvironmentManifestInput["validate"]): boolean {
  try {
    const defects: unknown = validate(structuredClone(PROBE), { productionHostnames: [] });
    return (
      Array.isArray(defects) &&
      PROBE_DEFECTS.every(([finding, field]) => (defects as CommittedManifestDefect[]).some((defect) => defect.finding === finding && defect.field === field))
    );
  } catch {
    return false;
  }
}

export function checkEnvironmentManifest(input: EnvironmentManifestInput): EnvironmentManifestVerdict {
  const findings: EnvironmentManifestCheckFinding[] = [];
  const placeholders: string[] = [];
  const unchecked = (file: string, message: string): void => {
    findings.push({ file, finding: "not_checked", field: "(manifest)", rule: "WF-21b", rules: ["WF-21b"], message: `${file}: ${message} (${cite("WF-21b")}).` });
  };

  if (!validates(input.validate)) {
    unchecked(
      "environment.validate",
      "the validator handed in does not refuse a manifest with a wildcard client id and an http issuer, so no manifest was read through it; hand in validateEnvironmentManifest of @yourfriendaaron/capability",
    );
    return { ok: false, findings, placeholders, report: `environment manifests: nothing checked\n  ${findings[0]?.message ?? ""}` };
  }

  // A production manifest of the wrong shape names no hostname; the validator reports its shape below.
  const hostnamesOf = (manifest: unknown): readonly string[] => {
    try {
      return input.hostnames(manifest as never);
    } catch {
      return [];
    }
  };
  const productionHostnames = new Set<string>();
  for (const { manifest } of input.manifests) {
    if (environmentOf(manifest) === "production") for (const hostname of hostnamesOf(manifest)) productionHostnames.add(hostname);
  }

  for (const { file, manifest, departures } of input.manifests) {
    let defects: readonly CommittedManifestDefect[];
    try {
      defects = input.validate(manifest, {
        productionHostnames: [...productionHostnames],
        ...(departures === undefined ? {} : { departures }),
      });
    } catch {
      unchecked(file, "the validator threw, so the manifest was not read; hand in validateEnvironmentManifest of @yourfriendaaron/capability and the manifest as the configuration accessor returns it");
      continue;
    }
    if (!Array.isArray(defects)) {
      unchecked(file, "the validator returned no list of findings, so the manifest was not read; hand in validateEnvironmentManifest of @yourfriendaaron/capability");
      continue;
    }
    if (defects.some((defect) => defect.finding === "placeholder")) {
      placeholders.push(file);
      continue;
    }
    for (const defect of defects) {
      const rule = ruleOf(defect);
      findings.push({
        file,
        finding: defect.finding,
        field: defect.field,
        rule,
        rules: [rule],
        message: `${file}: ${defect.field} ${defect.message} [${defect.finding}]; the kernel refuses to boot on this manifest (${cite(rule)}).`,
      });
    }
  }

  const ok = findings.length === 0;
  const read = input.manifests.length - placeholders.length;
  const summary = [
    input.manifests.length === 0 ? "no manifest handed in: nothing checked" : `${read} manifest(s) checked`,
    ...(placeholders.length > 0 ? [`left out, holding a placeholder: ${placeholders.join(", ")}`] : []),
  ].join("; ");
  return {
    ok,
    findings,
    placeholders,
    report: ok ? `environment manifests: ${summary}` : [`environment manifests: ${summary}`, ...findings.map((f) => `  ${f.message}`)].join("\n"),
  };
}

export const environmentManifestCheck: Check<object, { environment?: EnvironmentManifestInput }> = {
  name: "checkEnvironmentManifest",
  enforces: ["WF-21a", "WF-21b", "WF-21c", "MCP-21a", "MCP-16a", "JWT-18a"],
  description:
    "Every committed environment manifest that holds no placeholder passes the boot validator, validateEnvironmentManifest (packages/capability/test/environment-manifest.test.ts): no wildcard, pattern or duplicate in a list or a client id, https outside a native client's loopback redirect, an issuer and base URLs that are origins, and no departure that names no entry. A validator that does not refuse a known-bad manifest is refused.",
  runOnce: ({ options, apps }) => {
    const app = "environment";
    if (options.environment === undefined) {
      return apps.includes("kernel")
        ? [
            {
              app,
              rules: ["WF-21b"],
              message: `apps/kernel exists and no environment was handed in, so nothing reads the committed environment manifests; hand in each manifest with validateEnvironmentManifest and environmentManifestHostnames of @yourfriendaaron/capability (${cite("WF-21b")}).`,
            },
          ]
        : [];
    }
    return [
      ...checkEnvironmentManifest(options.environment).findings.map((finding) => ({ app, rules: finding.rules, message: finding.message })),
      ...(apps.includes("kernel") && options.environment.manifests.length === 0
        ? [
            {
              app,
              rules: ["WF-21b"],
              message: `apps/kernel exists and environment.manifests is empty, so no committed environment manifest is read; hand in each one the kernel loads, a draft that still holds placeholders included (${cite("WF-21b")}).`,
            },
          ]
        : []),
    ];
  },
};
