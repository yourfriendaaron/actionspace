/**
 * `checkAutomaticGrantAddenda` (`AUTHZ-14`): the automatic grants the kernel
 * declares and the ones each app's `SECURITY.md` names under "Automatic
 * grants" are the same, both ways: app, role, domains and `decided_in`. A
 * grant that confers a role with no agreement on record, or an agreement the
 * kernel does not carry out, fails.
 *
 * What it reads: the declarations as the kernel app's composition passes them
 * to `configureKernelIdentity`, handed in as `automaticGrants` (the same
 * imported list, never parsed out of source), and each app's `SECURITY.md`.
 * No build or CI file. A repository with a kernel that hands in no list fails,
 * so a declaration it never sees cannot pass.
 *
 * - An app whose `SECURITY.md` has no "Automatic grants" section, or no
 *   `SECURITY.md` at all, reads as grant-only, the same as "None declared.":
 *   it fails only when the kernel declares a grant for it. A missing
 *   `SECURITY.md` is the unassessed-app check's to report.
 * - A grant is one bullet:
 *   ``- role: `crm.user`; domains: `acme.com`, `acme.co.uk`; decided in: `specs/crm.md#access` ``.
 *   Domains compare as a set, exactly; `decided in` compares exactly.
 *
 * Not read: whether the decision named holds the agreement, and the reason's
 * wording, which the audit row carries.
 */

import { AutomaticGrantSchema } from "@yourfriendaaron/capability/automatic-grant";
import type { AutomaticGrant } from "@yourfriendaaron/capability/automatic-grant";
import { declaredAppKinds } from "@yourfriendaaron/capability/app-declarations";
import type { Check, LocatedFinding } from "./check.js";
import { cite } from "./cite.js";
import { markdownSections } from "./markdown-sections.js";
import type { RepositoryTree } from "./repository-tree.js";

const RULE = "AUTHZ-14";
const HEADING = "automatic grants";
const NONE = /^none declared\.?$/i;

/** One grant an app's addendum names. */
export interface AddendumGrant {
  role: string;
  domains: string[];
  decidedIn: string;
}

export interface AutomaticGrantAddendaInput {
  tree: RepositoryTree;
  /** The directory names under `apps/`. */
  apps: readonly string[];
  /** The list the kernel's composition passes to `configureKernelIdentity`; absent when not handed in. */
  automaticGrants: readonly unknown[] | undefined;
}

export interface AutomaticGrantAddendaResult {
  ok: boolean;
  findings: LocatedFinding[];
  report: string;
}

/** The grants an addendum's "Automatic grants" section names, and the lines it could not read; none for a missing section. */
export function addendumGrants(addendum: string | undefined): { grants: AddendumGrant[]; unread: string[]; none: boolean } {
  const section = [...markdownSections(addendum ?? "")].find(([title]) => title.startsWith(HEADING))?.[1];
  const lines = (section ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("<!--"));
  const grants: AddendumGrant[] = [];
  const unread: string[] = [];
  let none = false;
  for (const line of lines) {
    if (NONE.test(line)) {
      none = true;
      continue;
    }
    const bullet = /^[-*]\s+(.*)$/.exec(line);
    if (bullet === null) continue;
    const fields = new Map<string, string[]>();
    for (const part of (bullet[1] ?? "").split(";")) {
      const field = /^\s*(role|domains|decided in)\s*:\s*(.*)$/i.exec(part);
      if (field === null) continue;
      fields.set((field[1] ?? "").toLowerCase(), [...(field[2] ?? "").matchAll(/`([^`]+)`/g)].map((match) => match[1] ?? ""));
    }
    const role = fields.get("role");
    const domains = fields.get("domains");
    const decidedIn = fields.get("decided in");
    if (role?.length !== 1 || domains === undefined || domains.length === 0 || decidedIn?.length !== 1) {
      unread.push(line);
      continue;
    }
    grants.push({ role: role[0] ?? "", domains, decidedIn: decidedIn[0] ?? "" });
  }
  return { grants, unread, none };
}

const sameDomains = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && [...a].sort().join("\n") === [...b].sort().join("\n");

export function checkAutomaticGrantAddenda(input: AutomaticGrantAddendaInput): AutomaticGrantAddendaResult {
  const findings: LocatedFinding[] = [];
  const at = (app: string, message: string): void => {
    findings.push({ app, rules: [RULE], message: `${message} (${cite(RULE)}).` });
  };
  const kernel = declaredAppKinds({
    root: input.tree.root,
    directories: [...input.apps],
    file: (path) => input.tree.files.get(path),
  }).find((app) => app.kernel)?.name;
  if (input.automaticGrants === undefined) {
    if (kernel !== undefined) {
      at(
        kernel,
        `apps/${kernel} is the kernel and no automaticGrants was handed in, so no declaration is held to an app's SECURITY.md; pass the list the composition gives configureKernelIdentity, [] where it declares none`,
      );
    }
    return result(findings);
  }

  const declared = new Map<string, AutomaticGrant[]>();
  input.automaticGrants.forEach((entry, index) => {
    const parsed = AutomaticGrantSchema.safeParse(entry);
    if (!parsed.success) {
      at(kernel ?? "kernel", `automaticGrants[${index}] is not an automatic grant: ${parsed.error.issues.map((issue) => issue.message).join("; ")}`);
      return;
    }
    declared.set(parsed.data.app, [...(declared.get(parsed.data.app) ?? []), parsed.data]);
  });
  for (const app of declared.keys()) {
    if (!input.apps.includes(app)) at(kernel ?? "kernel", `the kernel declares an automatic grant for ${app}, which has no directory under apps/`);
  }

  for (const app of input.apps) {
    const path = `apps/${app}/SECURITY.md`;
    const { grants: named, unread, none } = addendumGrants(input.tree.files.get(path));
    for (const line of unread) {
      at(app, `${path} "Automatic grants" holds a line that names no role, domains and decided in: ${line}`);
    }
    if (none && named.length > 0) at(app, `${path} "Automatic grants" says "None declared." and names a grant`);
    for (const role of new Set(named.map((entry) => entry.role))) {
      if (named.filter((entry) => entry.role === role).length > 1) at(app, `${path} "Automatic grants" names ${role} more than once`);
    }
    const ours = declared.get(app) ?? [];
    for (const grant of ours) {
      const match = named.find((entry) => entry.role === grant.role);
      if (match === undefined) {
        at(app, `the kernel grants ${grant.role} automatically and ${path} "Automatic grants" does not name it; record the agreement there or remove the declaration`);
        continue;
      }
      if (!sameDomains(match.domains, grant.email_domains)) {
        at(app, `${grant.role}: the kernel's domains (${grant.email_domains.join(", ")}) are not ${path}'s (${match.domains.join(", ")})`);
      }
      if (match.decidedIn !== grant.decided_in) {
        at(app, `${grant.role}: the kernel's decided_in (${grant.decided_in}) is not ${path}'s (${match.decidedIn})`);
      }
    }
    for (const entry of named) {
      if (!ours.some((grant) => grant.role === entry.role)) {
        at(app, `${path} "Automatic grants" names ${entry.role} and the kernel declares no automatic grant of it`);
      }
    }
  }
  return result(findings);
}

function result(findings: LocatedFinding[]): AutomaticGrantAddendaResult {
  const ok = findings.length === 0;
  return {
    ok,
    findings,
    report: ok
      ? "automatic grants: every declaration matches its app's SECURITY.md"
      : findings.map((finding) => `automatic grants: ${finding.message}`).join("\n"),
  };
}

export const automaticGrantAddendaCheck: Check<object, { automaticGrants?: readonly unknown[] }> = {
  name: "checkAutomaticGrantAddenda",
  enforces: [RULE],
  description:
    "Each automatic grant the kernel declares is named, with the same domains and decided_in, under its app's SECURITY.md \"Automatic grants\", and each grant named there is declared; an app with no section is grant-only.",
  runOnce: ({ tree, apps, options }) => checkAutomaticGrantAddenda({ tree, apps, automaticGrants: options.automaticGrants }).findings,
};
