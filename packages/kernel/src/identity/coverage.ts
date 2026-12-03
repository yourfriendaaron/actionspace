/**
 * The grant coverage report (`IDN-11`, `guides/kernel-runsheet.md` Stage 4,
 * step 5): for each agent client, each agent tool of the app it reaches whose
 * required scope its grant does not hold. Such a tool is silently missing from
 * that client's tool list (`MCP-07`), so the report names it to the operator.
 *
 * A gap is information, not a defect: the report changes no grant and is never
 * sent to the client. Pure; the reconcile logs it at every deploy, and a
 * composition with a publish capability returns it from there.
 */

import type { KernelAppDefinition } from "./app-definition.js";

/** One agent client as the report reads it: its id, its connector name, the app it reaches and its grant. */
export interface CoverageClient {
  clientId: string;
  /** The connector definition's name. */
  name: string;
  /** The app whose agent tools the client is offered: its connector's `resource`. */
  resource: string;
  grant: readonly string[];
}

/** One agent tool a client's grant does not reach. */
export interface CoverageGap {
  clientId: string;
  client: string;
  tool: string;
  scope: string;
}

/** Every gap, by client in the order given, then by tool name. */
export function grantCoverage(input: {
  clients: readonly CoverageClient[];
  apps: readonly KernelAppDefinition[];
}): CoverageGap[] {
  const gaps: CoverageGap[] = [];
  for (const client of input.clients) {
    const app = input.apps.find((candidate) => candidate.name === client.resource);
    const tools = (app?.capabilities ?? [])
      .filter((capability) => capability.agentTool === true && capability.requiredScope !== undefined)
      .sort((a, b) => a.name.localeCompare(b.name, "en"));
    const held = new Set(client.grant);
    for (const tool of tools) {
      const scope = tool.requiredScope ?? "";
      if (!held.has(scope)) gaps.push({ clientId: client.clientId, client: client.name, tool: tool.name, scope });
    }
  }
  return gaps;
}
