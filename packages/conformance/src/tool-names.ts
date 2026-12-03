/**
 * Judged:
 * - `MCP-25`: a model is told only the names of tools it is offered. A tool's
 *   description and its schemas' descriptions name no capability the same
 *   caller may not be offered beside it, and no name pattern (`withdraw_*`,
 *   `read_pending_*`, `<x>_placeholder`).
 * `toolNameFindings` is the core: an adopter's own agent guard test runs it
 * over a prompt with the tools that turn is offered. `checkToolNames` runs it
 * over every `mcp` capability of the registry snapshot. `tools/list` filters
 * per caller scope (`MCP-07`), so what a caller is offered beside a tool
 * depends on the scopes it holds together: with no scope sets handed in
 * (`toolNameScopeSets`), every mcp capability of the app is offered beside
 * every other, so the check holds names of tools on no `mcp` surface and
 * name patterns; each set handed in narrows it to what a caller holding that
 * set is offered, and every set that offers the tool must offer every tool
 * it names. A title is never matched on (`MCP-04`).
 * Left to review: a description that points at a tool by a paraphrase.
 */

import { registryEntries } from "./attestations.js";
import type { Check } from "./check.js";
import { cite } from "./cite.js";

export interface ToolNameInput {
  /** A prompt or a description. */
  text: string;
  /** The tool names this turn is offered. */
  offered: Iterable<string>;
  /** Every capability name the app registers. */
  registered: Iterable<string>;
  /** The app's tool-name prefix such as `<app>_` (`MCP-02`): the bare and the prefixed form both match. */
  prefix?: string;
}

export interface ToolNamesFinding {
  rules: string[];
  capability: string;
  /** `summary`, or the path to a schema description such as `input.properties.note.description`. */
  field: string;
  /** The capability name or the pattern the text carries. */
  name: string;
  message: string;
}

export interface ToolNamesVerdict {
  ok: boolean;
  findings: ToolNamesFinding[];
  report: string;
}

export interface ToolNamesOptions {
  prefix?: string;
  /** The scope sets a caller can hold together; absent, every scope is one set. */
  scopeSets?: readonly (readonly string[])[];
}

/**
 * `MCP-02`: the prefix of an app's tool names, the app part in the tool-name
 * shape (`-` becomes `_`): `lab-desk`'s tools start `lab_desk_`. The same
 * mapping as capability's `mcpToolName`, held equal by the test.
 */
export function toolPrefixOf(app: string): string {
  return `${app.replaceAll("-", "_")}_`;
}

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** A token with a `*` next to an underscore, a `_placeholder` tail, or `<...>` joined to an underscore. */
function isNamePattern(token: string): boolean {
  if (!/[A-Za-z]/.test(token)) return false;
  return /_\*|\*_/.test(token) || /_placeholder$/.test(token) || /<[^<>]*>_|_<[^<>]*>/.test(token);
}

/** The offending names in `text`, deduplicated and sorted: registered names not offered, and name patterns. */
export function toolNameFindings(input: ToolNameInput): string[] {
  const offered = new Set(input.offered);
  const prefix = input.prefix ?? "";
  const found = new Set<string>();
  for (const name of new Set(input.registered)) {
    if (offered.has(name)) continue;
    const forms = prefix === "" ? [name] : [name, `${prefix}${name}`];
    for (const form of forms) {
      if (new RegExp(`(?<![A-Za-z0-9_])${escape(form)}(?![A-Za-z0-9_])`).test(input.text)) found.add(form);
    }
  }
  for (const token of input.text.match(/[A-Za-z0-9_*<>]+/g) ?? []) {
    if (isNamePattern(token)) found.add(token);
  }
  return [...found].sort();
}

/** Every string `description` in a JSON schema, with its path. */
function schemaDescriptions(node: unknown, path: string, out: Array<[string, string]>): void {
  if (Array.isArray(node)) {
    node.forEach((item, i) => schemaDescriptions(item, `${path}[${i}]`, out));
  } else if (isObject(node)) {
    for (const [key, value] of Object.entries(node)) {
      if (key === "description" && typeof value === "string") out.push([`${path}.description`, value]);
      else schemaDescriptions(value, `${path}.${key}`, out);
    }
  }
}

export function checkToolNames(snapshot: string | unknown, options: ToolNamesOptions = {}): ToolNamesVerdict {
  const entries = registryEntries(snapshot) ?? [];
  const nameOf = (e: Record<string, unknown>) => (typeof e["name"] === "string" ? e["name"] : "(unnamed)");
  const onMcp = (e: Record<string, unknown>) => Array.isArray(e["surfaces"]) && e["surfaces"].includes("mcp");
  const registered = entries.map(nameOf);
  const findings: ToolNamesFinding[] = [];

  const mcp = entries.filter(onMcp);
  const scopeOf = (e: Record<string, unknown>) => String(e["required_scope"] ?? "");
  const sets = options.scopeSets ?? [mcp.map(scopeOf)];

  for (const entry of mcp) {
    const name = nameOf(entry);
    const scope = scopeOf(entry);
    // Offered beside it: what every scope set that offers it also offers.
    const holding = sets.filter((set) => set.includes(scope));
    const offered = holding.length === 0 ? [name] : mcp.filter((other) => holding.every((set) => set.includes(scopeOf(other)))).map(nameOf);
    const fields: Array<[string, string]> = [];
    if (typeof entry["summary"] === "string") fields.push(["summary", entry["summary"]]);
    schemaDescriptions(entry["input"], "input", fields);
    schemaDescriptions(entry["output"], "output", fields);
    for (const [field, text] of fields) {
      for (const bad of toolNameFindings({ text, offered, registered, ...(options.prefix === undefined ? {} : { prefix: options.prefix }) })) {
        findings.push({
          rules: ["MCP-25"],
          capability: name,
          field,
          name: bad,
          message: `${name}: ${field} names "${bad}", a tool or a name pattern the same caller is not offered beside it; a model is told only the names of tools it is offered (${cite("MCP-25")}).`,
        });
      }
    }
  }

  const ok = findings.length === 0;
  return {
    ok,
    findings,
    report: ok ? "No description names a tool its caller is not offered, or a name pattern." : findings.map((f) => `MCP-25: ${f.message}`).join("\n"),
  };
}

export const toolNamesCheck: Check<object, { toolNameScopeSets?: Readonly<Record<string, readonly (readonly string[])[]>> }> = {
  name: "checkToolNames",
  enforces: ["MCP-25"],
  description:
    "A description or schema description of an mcp capability names no capability its caller is not offered beside it (with no toolNameScopeSets option, every mcp capability of the app is offered beside every other; toolNameScopeSets narrows it to the sets a caller holds together), and no name pattern such as withdraw_*, read_pending_* or <x>_placeholder.",
  run: (app) => {
    if (app.snapshot === undefined) return [];
    const scopeSets = app.options.toolNameScopeSets?.[app.name];
    return checkToolNames(app.registry, { prefix: toolPrefixOf(app.name), ...(scopeSets === undefined ? {} : { scopeSets }) }).findings;
  },
};
