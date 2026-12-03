/**
 * `visibility-declared` is inert without its `resources` option, so an app
 * that activated visibility (`CAP-19`) runs it for nothing. Reads the registry
 * snapshot (`CAP-14`) and the option as the resolved ESLint config gives it
 * (`["error", { resources: [...] }]`, or the bare list).
 *
 * Judged: a resource type a row names that the option omits (the owner
 * form's is its `resource_type` after the domain); once any row
 * declares a form or opt-out, a row with `visibility` null (absence grants).
 * The change read, the row carrying `watch`, is not one: the registry refuses
 * it a visibility, and each watched type's read scope admits the call and
 * names what the answer may hold (`CAP-29`, `CAP-07`). Nor is the search, the
 * row carrying `search`: the registry refuses it a visibility of its own, and
 * each entry is admitted by its own type's read scope and visibility
 * (`CAP-20`).
 * No row declaring visibility and an empty option passes (`SEC-11`). Left to
 * review: whether a resource type is visibility-bearing at all.
 */

import { join } from "node:path";
import { registryEntries } from "./attestations.js";
import type { Check } from "./check.js";
import { cite } from "./cite.js";
import { severityOf } from "./severity.js";

export interface VisibilityOptionInput {
  snapshot: string | unknown;
  /** The resolved `visibility-declared` entry, or the `resources` list itself. */
  registered: unknown;
}

export interface VisibilityOptionFinding {
  rules: string[];
  capability: string;
  kind: "unregistered_resource" | "visibility_absent";
  resource?: string;
  message: string;
}

export interface VisibilityOptionVerdict {
  ok: boolean;
  findings: VisibilityOptionFinding[];
  report: string;
}

function resourcesOf(registered: unknown): string[] {
  if (!Array.isArray(registered)) return [];
  const head = registered[0];
  const isEntry =
    severityOf(registered) !== undefined &&
    (registered.length === 1 || typeof registered[1] === "object");
  if (isEntry) {
    if (severityOf(head) === "off") return [];
    const options = registered[1] as { resources?: unknown } | null | undefined;
    const list = options?.resources;
    return Array.isArray(list) ? list.filter((r): r is string => typeof r === "string") : [];
  }
  return registered.filter((r): r is string => typeof r === "string");
}

export function checkVisibilityOption(input: VisibilityOptionInput): VisibilityOptionVerdict {
  const registered = new Set(resourcesOf(input.registered));
  const rule = cite("CAP-19");
  const findings: VisibilityOptionFinding[] = [];
  const entries = registryEntries(input.snapshot);
  if (entries === undefined) {
    findings.push({
      rules: ["CAP-19"],
      capability: "(none)",
      kind: "visibility_absent",
      message: `the snapshot is not a serialized registry: expected a list of capabilities (${rule}).`,
    });
    return verdict(findings);
  }
  const nameOf = (e: Record<string, unknown>) => (typeof e["name"] === "string" ? e["name"] : "(unnamed)");
  const declared = (e: Record<string, unknown>) => typeof e["visibility"] === "object" && e["visibility"] !== null;
  /** The change read: its watched types' read scopes stand where a visibility would (`CAP-29`). */
  const watches = (e: Record<string, unknown>) => typeof e["watch"] === "object" && e["watch"] !== null;
  /** The search: each entry's own type's read scope and visibility admit it (`CAP-20`). */
  const searches = (e: Record<string, unknown>) => typeof e["search"] === "object" && e["search"] !== null;
  /** The upload tool: its ticket and the reference it becomes are bound to the issuing principal alone (`SEC-29a`). */
  const issuesUploads = (e: Record<string, unknown>) => e["file_intake"] === "upload_ticket";

  const seen = new Set<string>();
  for (const entry of entries) {
    const v = entry["visibility"];
    // The owner form governs its row's resource type, named in the option as the relation form's resource is (`AUTHZ-10`).
    const owned = declared(entry) && typeof (v as Record<string, unknown>)["owner"] === "string";
    const qualified = entry["resource_type"];
    const resource = !declared(entry)
      ? undefined
      : owned
        ? typeof qualified === "string" ? qualified.slice(qualified.indexOf(".") + 1) : undefined
        : (v as Record<string, unknown>)["resource"];
    if (typeof resource === "string" && !registered.has(resource) && !seen.has(resource)) {
      seen.add(resource);
      findings.push({
        rules: ["CAP-19"],
        capability: nameOf(entry),
        kind: "unregistered_resource",
        resource,
        message: `${nameOf(entry)}: resource type "${resource}" is not in the visibility-declared resources option, so the lint rule checks nothing for it (${rule}).`,
      });
    }
  }
  if (entries.some(declared)) {
    for (const entry of entries) {
      if (declared(entry) || watches(entry) || searches(entry) || issuesUploads(entry)) continue;
      findings.push({
        rules: ["CAP-19"],
        capability: nameOf(entry),
        kind: "visibility_absent",
        message: `${nameOf(entry)}: declares no visibility while the app activated it; absence grants every signed-in user the resource. Declare a form or an attested opt-out (${rule}).`,
      });
    }
  }
  return verdict(findings);
}

/** The lint rule whose `resources` option `checkVisibilityOption` reads. */
export const VISIBILITY_RULE = "actionspace/visibility-declared";

export const visibilityOptionCheck: Check = {
  name: "checkVisibilityOption",
  enforces: ["CAP-19"],
  description:
    "Every resource type the snapshot declares visibility for is in the visibility-declared lint option, and no capability omits visibility once the app activated it, but the change read, whose watched types' read scopes stand in its place, and the search, whose entries each type's own read scope and visibility admit.",
  run: async (app) => {
    if (app.snapshot === undefined) return [];
    const resolved = await app.options.lintConfig?.(join(app.tree.root, app.path, "src", "capabilities", "index.ts"));
    return checkVisibilityOption({ snapshot: app.registry, registered: resolved?.rules?.[VISIBILITY_RULE] }).findings;
  },
};

function verdict(findings: VisibilityOptionFinding[]): VisibilityOptionVerdict {
  const ok = findings.length === 0;
  return {
    ok,
    findings,
    report: ok ? "Visibility is declared wherever it is activated, and every resource type is registered." : findings.map((f) => `${f.kind}: ${f.message}`).join("\n"),
  };
}
