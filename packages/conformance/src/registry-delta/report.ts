/**
 * The gate over the loosening classifier: each finding of the change carries
 * an approval marker the change introduces, and each introduced marker
 * approves a finding. Base markers are inert, so the file is an append-only
 * ledger and a marker cannot precede its delta; a marker that approves
 * nothing, or whose digest its fields do not produce, fails the gate.
 */

import { cite } from "../cite.js";
import { stableStringify } from "../snapshot.js";
import { oneLine, parseJson } from "./entries.js";
import { UNAPPROVABLE_KINDS, markerFor, markerMatches, readMarkers } from "./markers.js";
import type { ApprovalMarker } from "./markers.js";
import { classifyRegistryDelta, deltaDigest } from "./permissive.js";
import type { DeltaFinding } from "./permissive.js";
import { isReachKind } from "./reach-kinds.js";
import type { Check } from "../check.js";

export interface RegistryDeltaInput {
  /** JSON text, or the parsed value. */
  previous: string | unknown;
  current: string | unknown;
  /** Absent means the file did not exist. */
  previousMarkers?: string | unknown;
  currentMarkers?: string | unknown;
}

export interface RegistryDeltaVerdict {
  ok: boolean;
  findings: DeltaFinding[];
  unapproved: DeltaFinding[];
  unmatched: ApprovalMarker[];
  corrupt: { marker: ApprovalMarker; computed: string }[];
  problems: string[];
  report: string;
}

/** Never throws; `ok` is false on unreadable input too. */
export function auditRegistryDelta(input: RegistryDeltaInput): RegistryDeltaVerdict {
  const problems: string[] = [];
  let findings: DeltaFinding[] = [];
  try {
    findings = classifyRegistryDelta(
      parseJson(input.previous, "the base snapshot", problems),
      parseJson(input.current, "the current snapshot", problems),
    );
  } catch (error) {
    problems.push(error instanceof Error ? error.message : String(error));
  }

  const base = readMarkers(input.previousMarkers, "the base markers", problems);
  const head = readMarkers(input.currentMarkers, "the current markers", problems);
  const carried = new Set(base.map((marker) => deltaDigest(marker)));
  const introduced = head.filter((marker) => !carried.has(deltaDigest(marker)));

  const corrupt: { marker: ApprovalMarker; computed: string }[] = [];
  for (const marker of introduced) {
    const computed = deltaDigest(marker);
    if (marker.digest !== computed) corrupt.push({ marker, computed });
  }

  const unapproved = findings.filter(
    (finding) => UNAPPROVABLE_KINDS.has(finding.kind) || !introduced.some((marker) => markerMatches(marker, finding)),
  );
  // A marker of a `ReachKind` approves what `auditRegistryDeltaReach` finds, and that check says when it is stale.
  const unmatched = introduced.filter(
    (marker) => !isReachKind(marker.kind) && !findings.some((finding) => markerMatches(marker, finding)),
  );

  const ok =
    problems.length === 0 &&
    unapproved.length === 0 &&
    unmatched.length === 0 &&
    corrupt.length === 0;

  return {
    ok,
    findings,
    unapproved,
    unmatched,
    corrupt,
    problems,
    report: render({ ok, findings, unapproved, unmatched, corrupt, problems }),
  };
}

function render(verdict: Omit<RegistryDeltaVerdict, "report">): string {
  if (verdict.ok) {
    const count = verdict.findings.length;
    return count === 0 ?
        "The registry delta is empty: no capability got more permissive."
      : `The registry delta carries ${count} change(s), and each one has an approval marker.`;
  }
  const lines: string[] = [];
  for (const problem of verdict.problems) lines.push(`unreadable: ${problem}`);
  for (const finding of verdict.unapproved) {
    if (UNAPPROVABLE_KINDS.has(finding.kind)) {
      lines.push(
        `refused [${finding.kind}] ${finding.message}`,
        `  at ${finding.path}`,
        `  from ${oneLine(finding.from)}`,
        `  to   ${oneLine(finding.to)}`,
      );
      continue;
    }
    lines.push(
      `unapproved [${finding.kind}] ${finding.message}`,
      `  at ${finding.path}`,
      `  from ${oneLine(finding.from)}`,
      `  to   ${oneLine(finding.to)}`,
      `  approve it by adding this marker, with the director's word in the note (${cite("CAP-14")}):`,
      indent(
        stableStringify(
          markerFor(finding, { approved_on: "YYYY-MM-DD", note: "who approved it, and why" }),
        ),
      ),
    );
  }
  for (const marker of verdict.unmatched) {
    lines.push(
      `stale marker [${marker.kind}] on ${marker.capability} at ${marker.path}: it approves no delta in this change. Either the values are typed wrong or the change it names never landed.`,
    );
  }
  for (const { marker, computed } of verdict.corrupt) {
    lines.push(
      `edited marker [${marker.kind}] on ${marker.capability}: its fields produce ${computed}, and it carries ${marker.digest}.`,
    );
  }
  return lines.join("\n");
}

function indent(text: string): string {
  return text
    .trimEnd()
    .split("\n")
    .map((line) => `    ${line}`)
    .join("\n");
}


export const auditRegistryDeltaCheck: Check = {
  name: "auditRegistryDelta",
  enforces: ["CAP-14", "AUD-04", "AUD-05", "CAP-22", "CAP-23", "CAP-24", "CAP-26"],
  gates: ["templates/capability-snapshot.test.ts"],
  description:
    "A registry change classifyRegistryDelta names as more permissive carries a matching approval marker: a dropped audit row, idempotency key, expected-version check or resource id path, and a moved lifecycle, among them.",
};
