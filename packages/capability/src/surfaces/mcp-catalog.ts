/**
 * The live catalog (`McpDeps.liveCatalog`): three tools whose names, schemas
 * and annotations never depend on the registry, listed beside every native
 * tool. A host that cached its tool list before a tool was added still holds
 * these three, so `find_tools` shows it the current catalog and a runner
 * reaches the new tool through the one pipeline (`MCP-08`).
 *
 * A runner admits a tool only when the annotations that tool projects are no
 * worse than the runner's own fixed ones (`MCP-03`) and the projection carries
 * no `_meta` a generic call cannot ride (`MCP-33`). Destructive, outward and
 * host-file tools are therefore native-only: the host's prompt still names them.
 */

import type { Tool } from "@modelcontextprotocol/sdk/types.js";

/** `MCP-03`'s four hints. */
export interface ToolAnnotations {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

/** The three tools' names for one app (`mcpToolName`). */
export interface CatalogNames {
  find: string;
  read: string;
  write: string;
}

/** Each the worst case of what the tool reaches. */
const FIXED = {
  find: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  read: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  write: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
} as const satisfies Record<keyof CatalogNames, ToolAnnotations>;

/** The catalog-only verbs, so a registry tool projecting to one of them is refused at mount. */
export const CATALOG_VERBS = { find: "find_tools", read: "run_read", write: "run_write" } as const;

const RUN_INPUT = {
  type: "object",
  properties: {
    name: { type: "string", description: "The tool's name, exactly as the catalog gives it." },
    arguments: {
      type: "object",
      additionalProperties: true,
      description: "The tool's input, matching the input_schema the catalog gives for it.",
    },
  },
  required: ["name"],
  additionalProperties: false,
} as const;

/** The three tools as `tools/list` serves them. No output schema: a runner answers with the inner tool's result. */
export function catalogTools(names: CatalogNames): Tool[] {
  return [
    {
      name: names.find,
      title: "Find the tools you can call now",
      description:
        "Lists every tool you can call on this app right now, including tools added after your tool list was loaded: " +
        "each tool's name, title, description, input schema, tier and the tool that runs it. Call it when no tool you " +
        `hold fits the task, or when a call is refused as an unknown tool or for invalid input. Run a tool it lists ` +
        `with \`${names.read}\` or \`${names.write}\`, as its dispatcher says; a tool whose dispatcher is "native" is called by its own name.`,
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: { ...FIXED.find },
    },
    {
      name: names.read,
      title: "Run a read tool",
      description:
        `Runs a tool that only reads, by its name and arguments, for a tool \`${names.find}\` lists with \`${names.read}\` ` +
        "as its dispatcher. It refuses a tool that changes anything and names the tool to use instead.",
      inputSchema: RUN_INPUT as unknown as Tool["inputSchema"],
      annotations: { ...FIXED.read },
    },
    {
      name: names.write,
      title: "Run a write tool",
      description:
        `Runs a tool that changes data, by its name and arguments, for a tool \`${names.find}\` lists with \`${names.write}\` ` +
        "as its dispatcher. It never runs a tool that deletes, reaches outside this app or takes a file from your chat: " +
        "those are called by their own names.",
      inputSchema: RUN_INPUT as unknown as Tool["inputSchema"],
      annotations: { ...FIXED.write },
    },
  ];
}

/** `MCP-03`: no hint of the tool worse than the runner's fixed one, and the same side of read-only. */
function admits(fixed: ToolAnnotations, tool: Tool): boolean {
  const hints = tool.annotations;
  if (hints === undefined || tool._meta !== undefined) return false;
  return (
    hints.readOnlyHint === fixed.readOnlyHint &&
    (fixed.destructiveHint || hints.destructiveHint !== true) &&
    (!fixed.idempotentHint || hints.idempotentHint === true) &&
    (fixed.openWorldHint || hints.openWorldHint !== true)
  );
}

/** The runner's name that admits `tool`, or `"native"` where neither does. */
export function dispatcherOf(names: CatalogNames, tool: Tool): string {
  if (admits(FIXED.read, tool)) return names.read;
  if (admits(FIXED.write, tool)) return names.write;
  return "native";
}

/** What a tool does, from its projected hints. */
export function tierOf(tool: Tool): "read" | "write" | "destructive" {
  if (tool.annotations?.destructiveHint === true) return "destructive";
  return tool.annotations?.readOnlyHint === true ? "read" : "write";
}

/** One entry of `find_tools`' answer. */
export function catalogEntry(names: CatalogNames, tool: Tool): Record<string, unknown> {
  return {
    name: tool.name,
    title: tool.title,
    description: tool.description,
    input_schema: tool.inputSchema,
    tier: tierOf(tool),
    dispatcher: dispatcherOf(names, tool),
  };
}

/** Why `runner` will not run `tool`, naming the tool to use; `undefined` when it will. */
export function tierRefusal(names: CatalogNames, runner: string, tool: Tool): { detail: string; tool: string } | undefined {
  const dispatcher = dispatcherOf(names, tool);
  if (dispatcher === runner) return undefined;
  if (dispatcher === "native") {
    return {
      detail:
        `\`${tool.name}\` is not run through \`${runner}\`: call \`${tool.name}\` by its own name. ` +
        "If your tool list lacks it, ask the person to refresh this connector's tools.",
      tool: tool.name,
    };
  }
  const what = dispatcher === names.read ? "only reads" : "changes data";
  return { detail: `\`${tool.name}\` ${what}: run it with \`${dispatcher}\`.`, tool: dispatcher };
}

/** The runner's own input, before the inner arguments go to the pipeline raw. */
export function runInputIssues(raw: unknown): { path: string; code: string; message: string }[] {
  const issues: { path: string; code: string; message: string }[] = [];
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return [{ path: "", code: "invalid_type", message: "Expected an object with name and arguments." }];
  }
  const record = raw as Record<string, unknown>;
  if (typeof record["name"] !== "string") {
    issues.push({ path: "name", code: "invalid_type", message: "Expected the tool's name as a string." });
  }
  const args = record["arguments"];
  if (args !== undefined && (args === null || typeof args !== "object" || Array.isArray(args))) {
    issues.push({ path: "arguments", code: "invalid_type", message: "Expected the tool's input as an object." });
  }
  for (const key of Object.keys(record)) {
    if (key !== "name" && key !== "arguments") {
      issues.push({ path: key, code: "unrecognized_keys", message: "Pass only name and arguments." });
    }
  }
  return issues;
}
