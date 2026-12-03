/**
 * TEMPLATE — an app's own agent reads only the names of tools it is offered
 * (`contracts/mcp.md` `MCP-25`). Copy to `apps/<app>/test/agent-tool-names.test.ts`
 * and fill in the three imports below.
 *
 * For each scope set the agent turn can run with, it builds the turn's offered
 * tools and the text the model reads (the system prompt, any app notes the
 * turn adds, every offered tool's description and its schemas' descriptions)
 * and fails on any registered tool name that set does not offer, and on any
 * name pattern (`withdraw_*`) or placeholder. A narrowed scope set is the case
 * that matters: a prompt written for every scope names tools a narrower turn
 * is not offered. The registry snapshot's `mcp` descriptions are held by
 * `checkToolNames` in `checkRepository`; this file holds what only the app
 * knows, its own prompt and offered set.
 */
import { describe, expect, it } from "vitest";
import { toolNameFindings } from "@yourfriendaaron/conformance";
// FILL IN: the app's registry, the function that picks a turn's offered tools
// for a set of scopes, and the function that builds the text the model reads.
import { registry } from "../src/capabilities/index.js";
import { agentPromptText, offeredTools } from "../src/agent.js";

/** FILL IN: every scope set a turn runs with: the full set, and each narrower one a caller can hold. */
const SCOPE_SETS: Readonly<Record<string, readonly string[]>> = {
  full: [],
};

/** Every string `description` in a JSON schema. */
function descriptions(node: unknown): string[] {
  if (Array.isArray(node)) return node.flatMap(descriptions);
  if (typeof node !== "object" || node === null) return [];
  return Object.entries(node).flatMap(([key, value]) =>
    key === "description" && typeof value === "string" ? [value] : descriptions(value),
  );
}

describe("the agent reads only the names of tools it is offered (MCP-25)", () => {
  const registered = registry.all().map((capability) => capability.name);

  for (const [label, scopes] of Object.entries(SCOPE_SETS)) {
    it(`under ${label} scopes`, () => {
      const tools = offeredTools(scopes);
      const offered = tools.map((tool) => tool.name);
      const texts = [
        ["prompt", agentPromptText(scopes)],
        ...tools.flatMap((tool) => [
          [`${tool.name}.description`, tool.description],
          ...descriptions(tool.input_schema).map((text) => [`${tool.name}.input_schema`, text]),
        ]),
      ] as const;
      const found = texts.flatMap(([where, text]) =>
        toolNameFindings({ text, offered, registered }).map((name) => `${where}: ${name}`),
      );
      expect(found).toEqual([]);
    });
  }
});
