/**
 * The approval marker: `{ capability, kind, path, from, to, digest,
 * approved_on, note }`, bound to one delta by its five identity fields, so it
 * cannot be recycled for a different change. The digest is an integrity check,
 * not a lock: matching is on the values.
 */

import { z } from "zod";
import { stableStringify } from "../snapshot.js";
import { parseJson } from "./entries.js";
import { DELTA_KINDS } from "./permissive.js";
import type { DeltaFinding, DeltaKind } from "./permissive.js";
import { REACH_KINDS } from "./reach-kinds.js";
import type { ReachKind, RegistryReachFinding } from "./reach-kinds.js";

/** Kinds whose fix is in the declaration, never a marker: a marker naming one is refused. */
export const UNAPPROVABLE_KINDS: ReadonlySet<DeltaKind> = new Set<DeltaKind>(["metric_meaning_moved"]);
const APPROVABLE_KINDS = [
  ...(Object.keys(DELTA_KINDS) as DeltaKind[]).filter((kind) => !UNAPPROVABLE_KINDS.has(kind)),
  ...(Object.keys(REACH_KINDS) as ReachKind[]),
];

export const ApprovalMarkerSchema = z
  .object({
    capability: z.string().min(1),
    kind: z.enum(APPROVABLE_KINDS as [DeltaKind | ReachKind, ...(DeltaKind | ReachKind)[]]),
    path: z.string().min(1),
    from: z.unknown(),
    to: z.unknown(),
    digest: z.string().regex(/^[0-9a-f]{16}$/),
    approved_on: z.iso.date(),
    /** An empty note is an approval nobody can read back. */
    note: z.string().min(1),
  })
  .strict();

export type ApprovalMarker = z.infer<typeof ApprovalMarkerSchema>;

export function markerMatches(marker: ApprovalMarker, finding: DeltaFinding | RegistryReachFinding): boolean {
  return (
    marker.capability === finding.capability &&
    marker.kind === finding.kind &&
    marker.path === finding.path &&
    stableStringify(marker.from ?? null) === stableStringify(finding.from ?? null) &&
    stableStringify(marker.to ?? null) === stableStringify(finding.to ?? null)
  );
}

export function markerFor(
  finding: DeltaFinding | RegistryReachFinding,
  approval: { approved_on: string; note: string },
): ApprovalMarker {
  return {
    capability: finding.capability,
    kind: finding.kind,
    path: finding.path,
    from: finding.from ?? null,
    to: finding.to ?? null,
    digest: finding.digest,
    approved_on: approval.approved_on,
    note: approval.note,
  };
}

export function readMarkers(
  value: string | unknown,
  label: string,
  problems: string[],
): ApprovalMarker[] {
  if (value === undefined || value === null || value === "") return [];
  const parsed = parseJson(value, label, problems);
  if (!Array.isArray(parsed)) {
    problems.push(`${label} is not a list of approval markers.`);
    return [];
  }
  const markers: ApprovalMarker[] = [];
  for (const [index, entry] of parsed.entries()) {
    const result = ApprovalMarkerSchema.safeParse(entry);
    if (result.success) markers.push(result.data);
    else problems.push(`${label}, entry ${index}: ${result.error.issues[0]?.message ?? "invalid"}`);
  }
  return markers;
}
