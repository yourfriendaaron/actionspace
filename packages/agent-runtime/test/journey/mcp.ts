/**
 * The external variant of journey J1: the fixture's `funding` app serves its
 * agent surface (`packages/capability/src/surfaces/mcp.ts`, `mcpHttpHandler`)
 * and a scripted MCP client, acting as the cloud agent, calls it over
 * Streamable HTTP. Each call carries a bearer token the client exchanged for
 * that one act on the agent's request record, the same exchange the native
 * agent task makes, and the task's correlation id.
 */
import { mcpHttpHandler } from "../../../capability/src/surfaces/mcp.js";
import type { McpHttpHandler } from "../../../capability/src/surfaces/mcp.js";
import type { ToolCall } from "../../src/index.js";
import { FUNDING_NAMES } from "../../../kernel-fixture/src/capabilities/funding-grant/names.js";
import { FUNDING_BASE } from "./kernel.js";
import type { JourneyWorld } from "./world.js";

/** The fixture's agent surface, mounted at `/mcp`. */
export function fundingMcpSurface(world: JourneyWorld): McpHttpHandler {
  let requests = 0;
  return mcpHttpHandler({
    app: FUNDING_NAMES.app,
    version: "1.0.0",
    registry: world.registry,
    invoke: world.invoke,
    verifier: world.kernel.verifier,
    allowedOrigins: [],
    resourceMetadataUrl: `${FUNDING_BASE}/.well-known/oauth-protected-resource`,
    typeBaseUri: `${FUNDING_BASE}/errors`,
    newCorrelationId: () => `cor_mcp_${String(++requests)}`,
    newRequestId: () => `req_mcp_${String(requests)}`,
    logger: world.logger,
  });
}

/** The part of a `tools/call` result the client reads. */
interface CallToolResult {
  readonly isError?: boolean;
  readonly structuredContent?: unknown;
}

/** One tool call's answer, as the client reads it. */
export type ExternalAnswer = { readonly ok: true; readonly output: unknown } | { readonly ok: false; readonly code: string };

/** The scripted external agent: a token per act, then `tools/call` with the act's idempotency key. */
export function scriptedMcpClient(world: JourneyWorld, surface: McpHttpHandler) {
  let id = 0;
  return {
    async call(call: ToolCall, idempotency_key: string): Promise<ExternalAnswer> {
      const { spec } = world;
      const { access_token } = await world.kernel.token.exchange({
        request_id: spec.request_id,
        envelope_id: spec.envelope_id,
        agent_sub: spec.agent.sub,
        audience: spec.app,
        correlation_id: spec.correlation_id,
      });
      id += 1;
      const response = await surface(
        new Request(`${FUNDING_BASE}/mcp`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${access_token}`,
            "x-correlation-id": spec.correlation_id,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id,
            method: "tools/call",
            params: { name: call.name, arguments: call.input, _meta: { idempotency_key } },
          }),
        }),
      );
      const answer = (await response.json()) as { result?: CallToolResult; error?: { data?: { code?: string } } };
      if (answer.error !== undefined) return { ok: false, code: answer.error.data?.code ?? "unknown" };
      const result = answer.result;
      if (result === undefined || result.isError === true) {
        const code = (result?.structuredContent as { code?: string } | undefined)?.code;
        return { ok: false, code: code ?? "unknown" };
      }
      return { ok: true, output: result.structuredContent };
    },
  };
}
