/**
 * The paths an app serves outside its registry (`api.md` "Non-capability
 * paths"), read from one table and used twice: as the `allow` option of
 * `no-hand-mounted-surface`, which refuses every other hand-registered route,
 * and by `checkUnauthenticatedRoutes` (`SEC-01a`).
 *
 * The app's table sits under a "Non-capability paths" heading in its
 * `README.md`, in the contract table's columns: path, auth, purpose. The three
 * literal rows of the contract's own table are allowed in every app.
 *
 * `checkUnauthenticatedRoutes` judges: a row with no literal path, no auth or
 * no reason; a row with a wildcard or a parameter, or under the versioned
 * prefix every capability's route carries (`/v1/`), where a route is a
 * capability; a path the lint option allows that no table names; a file under
 * the app's `src/surfaces/` the rule does not read at error; and a `mounts`
 * entry that names more than one file. A row inside an HTML comment is no
 * row.
 *
 * Not read: whether a row's route could be a capability (`CAP-13a`), whether
 * its handler authenticates as its auth cell says or its reason is true
 * (`SEC-01`), what a file named as a mount registers (`CAP-13a`), and a row
 * whose route no longer exists.
 */

import { join } from "node:path";
import type { Check } from "./check.js";
import { cite } from "./cite.js";
import { matchesAny } from "./eslint/paths.js";
import { filesUnder } from "./repository-tree.js";
import { severityOf } from "./severity.js";

export const HAND_MOUNT_RULE = "actionspace/no-hand-mounted-surface";
export const NON_CAPABILITY_HEADING = "Non-capability paths";

export interface NonCapabilityPath {
  path: string;
  auth: string;
  /** How the route is protected, or why it needs no protection. */
  reason: string;
}

/** The literal rows of `api.md` "Non-capability paths"; the pack's own test holds the two together. */
export const CORE_NON_CAPABILITY_PATHS: readonly NonCapabilityPath[] = [
  { path: "/health", auth: "none", reason: "Liveness. Static; touches no database, reveals no version." },
  { path: "/ready", auth: "none", reason: "Readiness. May check the database; returns no diagnostic detail." },
  { path: "/.well-known/oauth-protected-resource", auth: "none", reason: "Points agent clients at the kernel (`MCP-17`)." },
];

/** A path the lint can compare with a registration's: one literal, rooted, with no space, wildcard or parameter. */
const LITERAL_PATH = /^\/[^\s*:{}]*$/;
/** The prefix every capability's route carries (`API-03`); nothing under it is a non-capability path. */
const VERSIONED = /^\/v\d+(\/|$)/;

/** Every body row of the table under the heading, cells trimmed and the path's backticks dropped. */
export function nonCapabilityRows(markdown: string): NonCapabilityPath[] {
  const rows: NonCapabilityPath[] = [];
  let inside = false;
  let fence = false;
  let seen = 0;
  // A commented-out row is no row.
  for (const line of markdown.replace(/<!--[\s\S]*?(-->|$)/g, "").split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    if (fence) continue;
    const heading = /^#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    if (heading !== null) {
      inside = (heading[1] ?? "").toLowerCase() === NON_CAPABILITY_HEADING.toLowerCase();
      seen = 0;
      continue;
    }
    if (!inside || !line.trim().startsWith("|")) continue;
    seen += 1;
    const cells = line.trim().replace(/^\||\|$/g, "").split(/(?<!\\)\|/).map((cell) => cell.trim());
    // The header row, then the delimiter row.
    if (seen === 1 || cells.every((cell) => /^:?-+:?$/.test(cell))) continue;
    rows.push({
      path: (cells[0] ?? "").replace(/^`(.*)`$/, "$1"),
      auth: cells[1] ?? "",
      reason: cells[2] ?? "",
    });
  }
  return rows;
}

function rowFaults(rows: readonly NonCapabilityPath[], where: string): string[] {
  const rule = cite("SEC-01a");
  const faults: string[] = [];
  for (const row of rows) {
    if (!LITERAL_PATH.test(row.path)) {
      faults.push(
        `${where} has the row "${row.path}", which is not one literal path (a wildcard, a parameter or a description), so no check can tell which route it allows; write the path as the route registers it, one row per path (${rule}).`,
      );
      continue;
    }
    if (VERSIONED.test(row.path)) {
      faults.push(
        `${where} lists ${row.path}, which is under the versioned prefix every capability's route carries: a route there is a capability, mounted from the registry, never a row (${rule}; ${cite("CAP-13")}).`,
      );
      continue;
    }
    if (row.auth === "") faults.push(`${where} lists ${row.path} with no auth; write "none" or what authenticates it (${rule}).`);
    if (row.reason === "") {
      faults.push(`${where} lists ${row.path} with no reason; say how the route is protected, or why it reveals nothing (${rule}).`);
    }
  }
  return faults;
}

/**
 * The `allow` option of `no-hand-mounted-surface` from an app's `README.md`.
 * Throws on a row the lint could not hold a route to, naming `file`.
 */
export function nonCapabilityPaths(readme: string, file = "README.md"): { path: string; reason: string }[] {
  const rows = nonCapabilityRows(readme);
  const faults = rowFaults(rows, `${file} "${NON_CAPABILITY_HEADING}"`);
  if (faults.length > 0) throw new Error(faults.join("\n"));
  return rows.map(({ path, reason }) => ({ path, reason }));
}

export interface UnauthenticatedRoutesInput {
  /** The directory name under `apps/`. */
  app: string;
  /** `apps/<app>/README.md`; absent where the app has none. */
  readme?: string | undefined;
  /**
   * Every source file under the app's `src/surfaces/`, as its repository
   * path, with the resolved `no-hand-mounted-surface` entry of its own lint
   * config; `registered` is absent where no config was resolved for it.
   */
  surfaces: readonly { file: string; registered?: unknown }[];
}

export interface UnauthenticatedRoutesFinding {
  kind: "row" | "unlisted_path" | "unread_surface" | "wide_mount";
  rules: string[];
  message: string;
}

export interface UnauthenticatedRoutesVerdict {
  ok: boolean;
  findings: UnauthenticatedRoutesFinding[];
  report: string;
}

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined;

export function checkUnauthenticatedRoutes(input: UnauthenticatedRoutesInput): UnauthenticatedRoutesVerdict {
  const rule = cite("SEC-01a");
  const where = `apps/${input.app}/README.md "${NON_CAPABILITY_HEADING}"`;
  const rows = nonCapabilityRows(input.readme ?? "");
  const findings: UnauthenticatedRoutesFinding[] = rowFaults(rows, where).map((message) => ({ kind: "row", rules: ["SEC-01a"], message }));
  const listed = new Set([...CORE_NON_CAPABILITY_PATHS, ...rows].map((row) => row.path));

  const unread: string[] = [];
  const allowed = new Set<unknown>();
  const wide = new Set<string>();
  for (const { file, registered } of input.surfaces) {
    const options = Array.isArray(registered) ? registered[1] : undefined;
    const mounts = strings((Array.isArray(field(options, "mounts")) ? (field(options, "mounts") as unknown[]) : []).map((mount) => field(mount, "files")));
    for (const item of Array.isArray(field(options, "allow")) ? (field(options, "allow") as unknown[]) : []) allowed.add(field(item, "path"));
    // One entry names one adapter, so each is a file a reviewer reads (`CAP-13a`).
    for (const mount of mounts) if (/[*?]/.test(mount)) wide.add(mount);
    if (matchesAny(file, mounts.filter((mount) => !/[*?]/.test(mount)))) continue;
    const scope = field(options, "surfaces");
    if (severityOf(registered) !== "error" || (scope !== undefined && !matchesAny(file, strings(scope)))) unread.push(file);
  }
  if (unread.length > 0) {
    findings.push({
      rules: ["SEC-01a"],
      kind: "unread_surface",
      message: `${HAND_MOUNT_RULE} does not read ${unread.join(", ")} at error (the rule is off or absent there, or its surfaces option does not match), so a route the table does not name is refused by nothing; lint the file with the pack's recommended config, or name an adapter that walks the registry in the mounts option with its reason (${rule}).`,
    });
  }
  for (const mount of wide) {
    findings.push({
      rules: ["SEC-01a"],
      kind: "wide_mount",
      message: `the ${HAND_MOUNT_RULE} mounts option names "${mount}" for apps/${input.app}, which is more than one file; name each adapter that walks the registry by its own path, with its reason (${rule}).`,
    });
  }
  for (const path of allowed) {
    if (typeof path === "string" && listed.has(path)) continue;
    findings.push({
      rules: ["SEC-01a"],
      kind: "unlisted_path",
      message: `the ${HAND_MOUNT_RULE} option allows ${typeof path === "string" ? path : "an entry with no path"}, which ${where} does not name; add its row with its auth and reason, or drop the entry (${rule}).`,
    });
  }

  const ok = findings.length === 0;
  return {
    ok,
    findings,
    report: ok
      ? `${input.app}: every route outside the registry is a listed non-capability path`
      : findings.map((finding) => finding.message).join("\n"),
  };
}

export const unauthenticatedRoutesCheck: Check = {
  name: "checkUnauthenticatedRoutes",
  enforces: ["SEC-01a"],
  description:
    "Every row of an app's Non-capability paths table is one literal path outside the versioned prefix, with no wildcard or parameter, with its auth and its reason; the no-hand-mounted-surface lint reads every file under the app's src/surfaces at error but an adapter its mounts option names by its own path, and allows no path the table does not name.",
  run: async (app) => {
    const surfaces: { file: string; registered?: unknown }[] = [];
    for (const name of filesUnder(app.tree, `${app.path}/src/surfaces`).keys()) {
      if (!/\.[cm]?[jt]sx?$/.test(name) || name.endsWith(".d.ts")) continue;
      const file = `${app.path}/src/surfaces/${name}`;
      const resolved = await app.options.lintConfig?.(join(app.tree.root, file));
      surfaces.push({ file, registered: resolved?.rules?.[HAND_MOUNT_RULE] });
    }
    return checkUnauthenticatedRoutes({ app: app.name, readme: app.readme, surfaces }).findings;
  },
};
