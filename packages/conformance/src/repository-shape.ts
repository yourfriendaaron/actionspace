/**
 * `checkRepository`'s own clauses: each app commits its snapshot and surface
 * matrix (`CAP-14`), its `SECURITY.md` holds the addendum, and the workspace
 * holds the apps.
 *
 * The repository's shape, read from two files. `pnpm-workspace.yaml` lists
 * `apps/*` once an app exists and no member outside `apps/*` and `packages/*`
 * (`ARCH-03`). Each app's `SECURITY.md` carries a heading that starts
 * `Data classification` and one that starts `Deletion procedure` (`DATA-19`),
 * and one that starts `Restore test` (`DATA-18`). That section names the
 * `Recovery point objective` and the `Recovery time objective` and holds the
 * `YYYY-MM-DD` date of a restore no more than `RESTORE_MAX_AGE_DAYS` before
 * `today`; a date up to one day ahead is the same day in a timezone ahead of
 * UTC. An app with no production database writes the one line
 * `No production database.` there, which stands for all three. Where the
 * snapshot holds a `destructive` capability and a keyed one
 * (`idempotency: "key"`) of the same `resource_type`, the `Deletion procedure`
 * section holds the word `idempotency`: the window after which an erased
 * record's stored response is gone, and the job that holds it (`DATA-20`).
 *
 * Not read: a workspace exclusion (`!apps/legacy`), what an addendum section
 * says beyond those words, whether the restore happened or the app has a
 * production database after all, whether the window stated is the one the
 * store and the prune job hold (the app's own test of its timing constants
 * does, `ARCH-22d`), a keyed response that holds the text of a record of
 * another type.
 */

import { dayNumber, normalizeToday } from "./attestations.js";
import type { AppView, Check, RuleFinding } from "./check.js";
import { cite, docPath } from "./cite.js";

const WORKSPACE_FILE = "pnpm-workspace.yaml";
const WORKSPACE_MEMBERS = ["apps/*", "packages/*"];
const ADDENDUM_HEADINGS: readonly (readonly [string, string])[] = [
  ["Data classification", "DATA-19"],
  ["Deletion procedure", "DATA-19"],
  ["Restore test", "DATA-18"],
];
const ADDENDUM_TEMPLATE = "templates/app-SECURITY.template.md";
const RECOVERY_OBJECTIVES = ["Recovery point objective", "Recovery time objective"];
/** The one line that stands for a restore record where there is nothing to restore. */
export const NO_PRODUCTION_DATABASE = "No production database.";
/** A quarter plus grace (`DATA-18`). */
export const RESTORE_MAX_AGE_DAYS = 100;

/** The resource types the rows hold both a `destructive` capability and a keyed one for, sorted. */
function erasedKeyedTypes(rows: readonly Record<string, unknown>[]): string[] {
  const typesOf = (holds: (row: Record<string, unknown>) => boolean): Set<string> =>
    new Set(rows.filter(holds).map((row) => row["resource_type"]).filter((type): type is string => typeof type === "string"));
  const destructive = typesOf((row) => Array.isArray(row["side_effects"]) && row["side_effects"].includes("destructive"));
  const keyed = typesOf((row) => row["idempotency"] === "key");
  return [...destructive].filter((type) => keyed.has(type)).sort();
}

/** The entries of the top-level `packages:` list, block or flow; `undefined` when the file has none. */
function workspaceMembers(yaml: string): string[] | undefined {
  const lines = yaml.split(/\r?\n/);
  const start = lines.findIndex((line) => /^packages\s*:/.test(line));
  if (start === -1) return undefined;
  const entry = (text: string): string => text.trim().replace(/^(["'])(.*)\1$/, "$2");
  const flow = /^packages\s*:\s*\[(.*)\]/.exec(lines[start] ?? "");
  if (flow !== null) return (flow[1] ?? "").split(",").map(entry).filter(Boolean);
  const members: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^\s*(#.*)?$/.test(line)) continue;
    const item = /^\s*-\s+(.*?)\s*(?:\s#.*)?$/.exec(line);
    if (item === null) break;
    members.push(entry(item[1] ?? ""));
  }
  return members;
}

/** The `checkRepository` findings of an app's `SECURITY.md` (`DATA-19`, `DATA-18`, `DATA-20`). */
function addendumFindings(app: AppView): RuleFinding[] {
  const findings: RuleFinding[] = [];
  const add = (rules: string[], message: string): void => {
    findings.push({ rules, message });
  };
  const template = docPath(ADDENDUM_TEMPLATE);
  const today = normalizeToday(app.options.today);
  const todayDay = dayNumber(today) ?? 0;
  if (app.addendum === undefined) {
    add(
      ["DATA-18", "DATA-19"],
      `${app.path}/SECURITY.md does not exist. Copy ${template} and fill in its headings: ${ADDENDUM_HEADINGS.map(([heading]) => `"${heading}"`).join(", ")} (${cite("DATA-19")}, ${cite("DATA-18")}).`,
    );
  } else {
    for (const [heading, rule] of ADDENDUM_HEADINGS) {
      if (app.section(heading) !== undefined) continue;
      add([rule], `${app.path}/SECURITY.md has no heading that starts "${heading}"; add it as ${template} shows (${cite(rule)}).`);
    }
  }
  const deletion = app.section("Deletion procedure");
  const erased = deletion === undefined || app.snapshot === undefined ? [] : erasedKeyedTypes(app.rows ?? []);
  if (erased.length > 0 && !/idempotency/i.test(deletion ?? "")) {
    add(
      ["DATA-20"],
      `${app.path}/SECURITY.md "Deletion procedure" does not say how long a stored idempotency response of an erased record lasts: the snapshot holds a destructive capability and a keyed one for ${erased.map((type) => `"${type}"`).join(", ")}, and an erasure does not reach the response the keyed write stored. State the window (the store's retention plus the prune job's period, jitter and one missed run) and name the job, as ${template} shows (${cite("DATA-20")}).`,
    );
  }
  const restore = app.section("Restore test");
  if (restore !== undefined && !restore.split("\n").some((line) => line.trim() === NO_PRODUCTION_DATABASE)) {
    const where = `${app.path}/SECURITY.md "Restore test"`;
    const otherwise = `or, where the app has none, the one line "${NO_PRODUCTION_DATABASE}"`;
    const unnamed = RECOVERY_OBJECTIVES.filter((objective) => !restore.toLowerCase().includes(objective.toLowerCase()));
    if (unnamed.length > 0) {
      add(["DATA-18"], `${where} does not state the ${unnamed.map((objective) => `"${objective}"`).join(" or the ")}; write each with its value, ${otherwise} (${cite("DATA-18")}).`);
    }
    const days = [...restore.matchAll(/(?<!\d)\d{4}-\d{2}-\d{2}(?!\d)/g)]
      .map((match) => ({ day: match[0], number: dayNumber(match[0]) }))
      .filter((entry): entry is { day: string; number: number } => entry.number !== undefined);
    // One day of skew: a restore dated today in a timezone ahead of UTC.
    const past = days.filter((entry) => entry.number <= todayDay + 1).sort((a, b) => b.number - a.number)[0];
    if (past === undefined) {
      add(
        ["DATA-18"],
        `${where} records no dated restore${days.length > 0 ? ` (${days.map((entry) => entry.day).join(", ")} is after ${today})` : ""}; restore a backup into a non-production database, query it, and write the date as YYYY-MM-DD, ${otherwise} (${cite("DATA-18")}).`,
      );
    } else if (todayDay - past.number > RESTORE_MAX_AGE_DAYS) {
      add(
        ["DATA-18"],
        `${where} last records a restore on ${past.day}, more than ${RESTORE_MAX_AGE_DAYS} days before ${today}; restores are at least quarterly, so run one and write its date as YYYY-MM-DD, ${otherwise} (${cite("DATA-18")}).`,
      );
    }
  }
  return findings;
}


export const repositoryCheck: Check = {
  name: "checkRepository",
  enforces: ["CAP-14", "ARCH-03", "DATA-18", "DATA-19", "DATA-20"],
  gates: ["templates/conformance.test.ts"],
  description:
    "Every apps/<app> commits its registry snapshot and surface matrix, and passes the snapshot, migration and source checks below; the workspace members are apps/* and packages/*; each app's SECURITY.md carries the Data classification, Deletion procedure and Restore test headings, and under the last the recovery objectives and a restore dated within 100 days, or the line that says the app has no production database; where the snapshot holds a destructive capability and a keyed one of one resource type, the Deletion procedure names the idempotency window.",
  run: (app) => [
    ...(
      [
        ["capability-snapshot.json", app.snapshot],
        ["surface-matrix.json", app.matrix],
      ] as const
    )
      .filter(([, text]) => text === undefined)
      .map(([file]) => ({ rules: ["CAP-14"], message: `${app.path}/${file} is not committed, so no snapshot check reads this app (${cite("CAP-14")}).` })),
    ...addendumFindings(app),
  ],
  runOnce: ({ tree, apps }) => {
    const workspace = tree.files.get(WORKSPACE_FILE);
    const members = workspace === undefined ? undefined : workspaceMembers(workspace);
    const rules = ["ARCH-03"];
    return [
      ...(apps.length > 0 && !members?.includes("apps/*")
        ? [{ app: "workspace", rules, message: `${WORKSPACE_FILE} does not list "apps/*" under packages:, so apps/${apps[0]} is in no workspace; add it (${cite("ARCH-03")}).` }]
        : []),
      ...(members ?? [])
        .filter((member) => !member.startsWith("!") && !WORKSPACE_MEMBERS.includes(member))
        .map((member) => ({
          app: "workspace",
          rules,
          message: `${WORKSPACE_FILE} lists the member "${member}"; an app lives in apps/<name>/ and a shared package in packages/<name>/, so the members are "apps/*" and "packages/*" (${cite("ARCH-03")}).`,
        })),
    ];
  },
};
