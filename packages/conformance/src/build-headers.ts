/**
 * `API-20`, `ERR-14`. A REST answer names the running build (`AUD-06c`) and
 * the app's compatibility level (`CAP-14`) on every response, refusals
 * included; a caller whose level is below the server's is a `426`
 * `client_outdated` that names the server's level.
 *
 * Pure over the answer, so an app's own REST tests hold the surface to it
 * without a live server. The header strings are the wire contract, stated here
 * once for the check.
 */

import { cite } from "./cite.js";
import type { Check } from "./check.js";

/** `API-20`. The running build stamp on every response. */
export const BUILD_HEADER = "Actionspace-Build";

/** `API-20`. The app's compatibility level on every response. */
export const COMPAT_HEADER = "Actionspace-Compat";

/** `API-20`. The compatibility level the bundle sends on every request. */
export const CLIENT_COMPAT_HEADER = "Actionspace-Client-Compat";

/** `ERR-14`. The stable code of the 426 refusal. */
export const CLIENT_OUTDATED = "client_outdated";

/** The part of a response this check reads. */
export interface RestAnswer {
  readonly status: number;
  readonly headers: { get(name: string): string | null };
}

export type BuildHeaderFindingKind =
  | "build_missing"
  | "build_mismatch"
  | "compat_missing"
  | "compat_mismatch"
  | "outdated_status"
  | "outdated_code"
  | "outdated_level";

export interface BuildHeaderFinding {
  kind: BuildHeaderFindingKind;
  message: string;
}

export interface BuildHeaderVerdict {
  ok: boolean;
  findings: BuildHeaderFinding[];
  report: string;
}

/**
 * `API-20`: both headers, at the running build's values. `ERR-14`: with
 * `clientCompat` below the build's level, the answer is `426 client_outdated`
 * and its detail names the server's level.
 */
export function checkBuildHeaders(args: {
  answer: RestAnswer;
  build: { stamp: string; compat: number };
  /** The level the request sent, where it sent one. */
  clientCompat?: string;
  /** The refusal's parsed envelope, where the caller has one. */
  envelope?: unknown;
}): BuildHeaderVerdict {
  const findings: BuildHeaderFinding[] = [];
  const { answer, build } = args;

  const stamp = answer.headers.get(BUILD_HEADER);
  if (stamp === null) findings.push({ kind: "build_missing", message: `the answer carries no ${BUILD_HEADER} (${cite("API-20")}).` });
  else if (stamp !== build.stamp) findings.push({ kind: "build_mismatch", message: `${BUILD_HEADER} is "${stamp}", not the running build "${build.stamp}" (${cite("API-20")}, ${cite("AUD-06c")}).` });

  const compat = answer.headers.get(COMPAT_HEADER);
  if (compat === null) findings.push({ kind: "compat_missing", message: `the answer carries no ${COMPAT_HEADER} (${cite("API-20")}).` });
  else if (compat !== String(build.compat)) findings.push({ kind: "compat_mismatch", message: `${COMPAT_HEADER} is "${compat}", not the app's level ${String(build.compat)} (${cite("API-20")}, ${cite("CAP-14")}).` });

  const level = levelOf(args.clientCompat);
  if (level !== undefined && level < build.compat) {
    if (answer.status !== 426) {
      findings.push({ kind: "outdated_status", message: `a caller at level ${String(level)} was answered ${String(answer.status)}, not 426 (${cite("ERR-14")}).` });
    }
    const envelope = isObject(args.envelope) ? args.envelope : undefined;
    if (envelope?.["code"] !== CLIENT_OUTDATED) {
      findings.push({ kind: "outdated_code", message: `the refusal's code is not ${CLIENT_OUTDATED} (${cite("ERR-14")}).` });
    }
    const detail = envelope?.["detail"];
    if (typeof detail !== "string" || !detail.includes(String(build.compat))) {
      findings.push({ kind: "outdated_level", message: `the refusal does not name the server's level ${String(build.compat)} (${cite("ERR-14")}).` });
    }
  }

  return {
    ok: findings.length === 0,
    findings,
    report:
      findings.length === 0
        ? `The answer names build ${build.stamp} and compat ${String(build.compat)} (${cite("API-20")}).`
        : findings.map((finding) => `- ${finding.message}`).join("\n"),
  };
}

/** A decimal integer, or undefined for no level and for text that is not one. */
function levelOf(value: string | undefined): number | undefined {
  if (value === undefined || !/^[0-9]+$/.test(value.trim())) return undefined;
  const level = Number(value.trim());
  return Number.isSafeInteger(level) ? level : undefined;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export const buildHeadersCheck: Check = {
  name: "checkBuildHeaders",
  enforces: ["API-20", "ERR-14"],
  gates: ["templates/rest-surface.test.ts", "packages/capability/test/build-headers.test.ts"],
  description:
    "Every REST response, refusals included, carries Actionspace-Build and Actionspace-Compat; a caller whose Actionspace-Client-Compat is below the server's level is refused 426 client_outdated before authentication and its handler never runs, and a caller with no level is served (packages/capability/test/build-headers.test.ts).",
};
