/**
 * The JSON-RPC error mapping (`MCP-22`), decided here only; other refusals are
 * `isError` tool results. `-32601` is only an unknown tool or method (agents
 * switch tools on it), so a missing row is `-32002`, not the retryable `-32001`.
 */

import { JSONRPCMessageSchema } from "@modelcontextprotocol/sdk/types.js";
import { BadRequest, problemDetails } from "../errors.js";
import type { ProblemDetails } from "../errors.js";

export const JSONRPC_CODES = {
  parse_error: -32700,
  invalid_request: -32600,
  method_not_found: -32601,
  internal_error: -32603,
  row_not_found: -32002,
} as const;

/** The SDK reads `code`, `message`, `data` off the throw. */
export class McpProtocolError extends Error {
  readonly code: number;
  readonly data: ProblemDetails;
  constructor(code: number, envelope: ProblemDetails) {
    super(envelope.detail);
    this.name = "McpProtocolError";
    this.code = code;
    this.data = envelope;
  }
}

/** `undefined` for a tool result. */
export function protocolCodeFor(envelope: ProblemDetails): number | undefined {
  switch (envelope.code) {
    case "not_found":
      return JSONRPC_CODES.row_not_found;
    case "forbidden":
      return JSONRPC_CODES.internal_error;
    default:
      return envelope.status === 500 ? JSONRPC_CODES.internal_error : undefined;
  }
}

export type ParsedMcpBody =
  | { ok: true; body: unknown }
  | {
      ok: false;
      status: 400;
      body: {
        jsonrpc: "2.0";
        id: null;
        error: { code: number; message: string; data: ProblemDetails };
      };
    };

/** Before the transport, whose parser answers `-32700` with no envelope. Pass `body` as `{ parsedBody }`. */
export function parseMcpBody(
  text: string,
  args: { correlation_id: string; typeBaseUri: string },
): ParsedMcpBody {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
    // An unparseable body is the caller's error and the answer is its `-32700`
    // refusal, not an operational failure to log (`OBS-06`).
    // eslint-disable-next-line actionspace/require-log-in-fallback-catch
  } catch {
    return refusal(JSONRPC_CODES.parse_error, "The body is not valid JSON.", args);
  }
  const messages = Array.isArray(parsed) ? parsed : [parsed];
  const wellFormed =
    messages.length > 0 && messages.every((m) => JSONRPCMessageSchema.safeParse(m).success);
  if (!wellFormed) {
    return refusal(JSONRPC_CODES.invalid_request, "The body is not a JSON-RPC 2.0 message.", args);
  }
  return { ok: true, body: parsed };
}

function refusal(
  code: number,
  detail: string,
  args: { correlation_id: string; typeBaseUri: string },
): ParsedMcpBody {
  const envelope = problemDetails({ err: new BadRequest(detail), ...args });
  return {
    ok: false,
    status: 400,
    body: { jsonrpc: "2.0", id: null, error: { code, message: envelope.detail, data: envelope } },
  };
}
