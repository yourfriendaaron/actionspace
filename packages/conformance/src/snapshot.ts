/**
 * The registry as a reviewable diff (`contracts/guides/enforcement.md`). Keys
 * sorted at every level so the diff moves only when the registry does.
 */

import { cite } from "./cite.js";
import type { Check } from "./check.js";

/** Never `localeCompare`: collation varies by locale and ICU version across runtimes. */
function byCodePoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function stableStringify(value: unknown): string {
  return `${JSON.stringify(sortDeep(value), null, 2)}\n`;
}

function sortDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortDeep);
  if (value === null || typeof value !== "object") return value;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    byCodePoint(a, b),
  );
  return Object.fromEntries(entries.map(([k, v]) => [k, sortDeep(v)]));
}

export interface SnapshotDiff {
  matches: boolean;
  message: string;
}

/** Never throws. */
export function compareSnapshot(current: unknown, committed: string): SnapshotDiff {
  const rendered = stableStringify(current);
  if (rendered === committed) {
    return { matches: true, message: "The registry snapshot is current." };
  }
  const a = rendered.split("\n");
  const b = committed.split("\n");
  const at = a.findIndex((line, i) => line !== b[i]);
  const line = at === -1 ? Math.min(a.length, b.length) : at;
  return {
    matches: false,
    message:
      `The registry snapshot is stale at line ${line + 1}.\n` +
      `  committed: ${b[line] ?? "<end of file>"}\n` +
      `  current:   ${a[line] ?? "<end of file>"}\n` +
      "Regenerate it and read the diff: a widened scope, a dropped output " +
      `field or a new agent-visible capability all look like this (${cite("CAP-14")}).`,
  };
}

export const compareSnapshotCheck: Check = {
  name: "compareSnapshot",
  enforces: ["CAP-14", "API-02", "SEC-23", "JWT-12", "CAP-26a", "JWT-15a"],
  gates: ["templates/capability-snapshot.test.ts"],
  description:
    "The committed registry snapshot, rest bindings included, is the live registry; loading that registry fails where define() refuses a descriptor, an unbounded input string, array or upload, a malformed required_scope, a route that addresses a resource with no resource_id_path, a resource_id_path that names no input field and a restricted capability sharing its scope with an unrestricted one among them (packages/capability/test/define.test.ts).",
};
