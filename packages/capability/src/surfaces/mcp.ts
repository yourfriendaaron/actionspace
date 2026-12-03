/**
 * The agent surface, generated from the registry and mounted per connection so
 * `tools/list` is the caller's (`MCP-07`, advisory). Low-level handlers, not
 * `registerTool`, so raw arguments reach step 4 for validation and audit (`MCP-08`).
 * `mcpHttpHandler` is the surface over HTTP, and the one transport an app serves.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { CapabilityFields, RegisteredCapability, SideEffect } from "../descriptor.js";
import { admittingScopes, publishedFailureStates, writes } from "../descriptor.js";
import type { AuthzContext } from "../context.js";
import type { Invoke } from "../pipeline.js";
import type { Registry } from "../registry.js";
import { DomainError, InvalidInput, NotFound } from "../errors.js";
import { metricOf } from "../metric.js";
import type { ProblemDetails } from "../errors.js";
import type { Logger } from "../ports.js";
import type { FileIntake } from "../file-intake.js";
import { HOST_FILE_PARAMS_META, UPLOAD_TOOL_TEXT, hostFileFields } from "../file-intake.js";
import { failureAnswer, idempotencyKeyFrom } from "./edge.js";
import { CATALOG_VERBS, catalogEntry, catalogTools, runInputIssues, tierRefusal } from "./mcp-catalog.js";
import type { CatalogNames } from "./mcp-catalog.js";
import { JSONRPC_CODES, McpProtocolError, protocolCodeFor } from "./mcp-errors.js";
import { createMcpHttpHandler } from "./mcp-http.js";
import type { McpHttpDeps, McpHttpHandler } from "./mcp-http.js";
import { requestScopeOf } from "./mcp-request.js";

export {
  DEFAULT_MCP_MAX_BODY_BYTES,
  DEFAULT_MCP_MAX_SESSIONS,
  DEFAULT_MCP_MAX_SESSIONS_PER_PRINCIPAL,
  DEFAULT_MCP_SESSION_IDLE_SECONDS,
  mcpScopes,
  wwwAuthenticate,
} from "./mcp-http.js";
export type { McpHttpDeps, McpHttpHandler, McpSessionOptions } from "./mcp-http.js";

export { JSONRPC_CODES, McpProtocolError, parseMcpBody, protocolCodeFor } from "./mcp-errors.js";
export type { ParsedMcpBody } from "./mcp-errors.js";

/** `MCP-02`: what agent hosts accept, narrowed to snake_case. */
const TOOL_NAME = /^[a-z][a-z0-9_]{0,63}$/;

/**
 * `MCP-02`: the tool name of an app's capability, `<app>_<verb_noun>`, no
 * dots (agent hosts reject them), with the app part in the tool-name shape
 * (`-` becomes `_`): `lab-desk`'s `read_paper` is `lab_desk_read_paper`. A
 * call resolves back to its capability through the tools listed, never by
 * parsing the name. agent-runtime's `toolNameOf`, which a workflow bundle
 * imports without this module, and conformance's `toolPrefixOf` are the
 * same mapping, held equal by their tests.
 */
export function mcpToolName(app: string, capability: string): string {
  return `${app.replaceAll("-", "_")}_${capability}`;
}

/** `MCP-02`: a capability's tool name (`mcpToolName`). */
export function toolName(app: string, cap: CapabilityFields): string {
  return mcpToolName(app, cap.name);
}

/** `MCP-03`: all four, from `side_effects` and `invokes_destructive`. */
export function annotationsFor(
  effects: readonly SideEffect[],
  invokesDestructive = false,
): {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
} {
  return {
    readOnlyHint: !writes({ side_effects: effects }) && !invokesDestructive,
    destructiveHint: effects.includes("destructive") || invokesDestructive,
    idempotentHint: effects.includes("idempotent"),
    openWorldHint: effects.includes("external"),
  };
}

/** `MCP-07`, `AUTHZ-03`: scopes, never roles. Row visibility depends on arguments, so is not applied. */
export function visibleTo(registry: Registry, ctx: AuthzContext): RegisteredCapability[] {
  return registry
    .offeredOn("mcp")
    .filter((cap) => admittingScopes(cap).some((scope) => ctx.scopes.includes(scope)));
}

export interface McpDeps {
  app: string;
  registry: Registry;
  invoke: Invoke;
  /** For THIS connection. */
  ctx: AuthzContext;
  typeBaseUri: string;
  newCorrelationId: () => string;
  newRequestId: () => string;
  /** Every 5xx and 401 is logged (`OBS-05`). */
  logger: Logger;
  /**
   * `MCP-33`: the app's file intake. Where it takes host files, a tool whose
   * input has a top-level `fileRef(kind, { host_file: true })` field lists it in
   * `_meta["openai/fileParams"]`; absent, no tool does.
   */
  fileIntake?: Pick<FileIntake, "host_files">;
  /**
   * The live catalog: beside every native tool, `<app>_find_tools`,
   * `<app>_run_read` and `<app>_run_write`, which never change, so a host
   * holding an earlier tool list still reaches a tool added since. Off by
   * default. Destructive, outward and host-file tools stay native-only.
   */
  liveCatalog?: boolean;
}

/**
 * The agent surface over HTTP (`MCP-06`, `MCP-16b`, `MCP-20`): the answer to
 * every request on the app's agent path. An unprojectable registry refuses
 * here, at boot.
 */
export function mcpHttpHandler(deps: McpHttpDeps): McpHttpHandler {
  assertProjectable(deps);
  const own = {
    ...(deps.fileIntake === undefined ? {} : { fileIntake: deps.fileIntake }),
    ...(deps.liveCatalog === undefined ? {} : { liveCatalog: deps.liveCatalog }),
  };
  return createMcpHttpHandler((server, base) => {
    mount(server, { ...base, ...own }, (extra) => {
      const scope = requestScopeOf((extra as { authInfo?: unknown } | undefined)?.authInfo);
      if (scope !== undefined) return scope;
      // No context to fall back on: a call the transport did not vouch for is refused (`JWT-06`).
      const err = new Error("The transport carried no verified context to the handler.");
      throw new McpProtocolError(JSONRPC_CODES.internal_error, envelopeFor(err, base));
    });
  }, deps);
}

/** For a transport the library does not serve, a test's in-memory pair. No fallback to `registerTool` (`MCP-08`). */
export function mountMcp(server: McpServer, deps: McpDeps): void {
  assertProjectable(deps);
  mount(server, deps, () => ({ ctx: deps.ctx }));
}

type MountDeps = Omit<McpDeps, "ctx">;
/** Who a message runs as: the connection's context, or the one its own HTTP request verified. */
type ContextFor = (extra: unknown) => { ctx: AuthzContext; correlation_id?: string };

/** `setRequestHandler` parses only the protocol envelope, never the tool's input. */
function mount(server: McpServer, deps: MountDeps, contextFor: ContextFor): void {
  const low = lowLevelServer(server);
  if (low === undefined) {
    throw new Error(
      "mountMcp requires an McpServer whose low-level Server is reachable at " +
        "`server.server` (MCP-08): the request-handler path is what keeps " +
        "argument validation in the pipeline.",
    );
  }
  // Nothing emits `list_changed`: the catalog is the caller's own scopes'.
  low.registerCapabilities({ tools: { listChanged: false } });
  // `MCP-22`: an unknown method is `-32601` with the envelope in `data`.
  low.fallbackRequestHandler ??= (request) => {
    const err = new DomainError({ code: "not_found", detail: `No method ${request.method}.` });
    const envelope = envelopeFor(err, deps);
    // No method name: caller-written (`OBS-09`).
    deps.logger.internal("route_not_found", { surface: "mcp", correlation_id: envelope.correlation_id });
    throw new McpProtocolError(JSONRPC_CODES.method_not_found, envelope);
  };
  // `MCP-07`: resolved for the context of each message, so a session shows and
  // runs what the request's own token reaches, never what its opener's did.
  const catalog = catalogNamesOf(deps);
  const hostFiles = deps.fileIntake?.host_files === true;
  /** The caller's catalog, projected as `tools/list` serves it. */
  const projected = (ctx: AuthzContext) => {
    const visible = visibleTo(deps.registry, ctx);
    return visible.map((cap) => ({ cap, tool: toolDefinition(deps.app, cap, visible, hostFiles) }));
  };
  low.setRequestHandler(ListToolsRequestSchema, (_request, extra) => {
    const tools = projected(contextFor(extra).ctx).map(({ tool }) => tool);
    return { tools: catalog === undefined ? tools : [...tools, ...catalogTools(catalog)] };
  });

  low.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const scope = contextFor(extra);
    const name = request.params.name;
    const idempotencyKey = idempotencyKeyFrom(request.params._meta?.["idempotency_key"]);
    if (catalog !== undefined && name === catalog.find) {
      const tools = projected(scope.ctx).map(({ tool }) => catalogEntry(catalog, tool));
      return { content: [{ type: "text" as const, text: JSON.stringify({ tools }) }], structuredContent: { tools } };
    }
    if (catalog !== undefined && (name === catalog.read || name === catalog.write)) {
      const raw = request.params.arguments;
      const issues = runInputIssues(raw);
      if (issues.length > 0) return errorResult(hinted(envelopeFor(new InvalidInput(issues), deps, scope), deps));
      const run = raw as { name: string; arguments?: unknown };
      // `MCP-07`, `AUTHZ-03`: a name the caller cannot see is refused as a native call to it is.
      const found = projected(scope.ctx).find(({ tool }) => tool.name === run.name);
      if (found === undefined) unknownTool(run.name, deps, scope);
      const refused = tierRefusal(catalog, name, found.tool);
      if (refused !== undefined) {
        // `AUD-03`: refused by the pipeline after authorization, so the attempt is audited; the handler never runs.
        const err = new DomainError({ code: "bad_request", detail: refused.detail, extensions: { tool: refused.tool } });
        return invocationFor(found.cap, deps, scope, err)(run.arguments, undefined);
      }
      // `MCP-08`, `CAP-07`, `AUD-06`: the inner capability's own invocation, as a native call runs it.
      return invocationFor(found.cap, deps, scope)(run.arguments, idempotencyKey);
    }
    const cap = visibleTo(deps.registry, scope.ctx).find((seen) => toolName(deps.app, seen) === name);
    if (cap === undefined) unknownTool(name, deps, scope);
    return invocationFor(cap, deps, scope)(request.params.arguments, idempotencyKey);
  });
}

function catalogNamesOf(deps: Pick<McpDeps, "app" | "liveCatalog">): CatalogNames | undefined {
  if (deps.liveCatalog !== true) return undefined;
  const names = {
    find: mcpToolName(deps.app, CATALOG_VERBS.find),
    read: mcpToolName(deps.app, CATALOG_VERBS.read),
    write: mcpToolName(deps.app, CATALOG_VERBS.write),
  };
  // `MCP-02`: the three meet the envelope every listed tool does.
  for (const name of Object.values(names)) {
    if (!TOOL_NAME.test(name)) throw new Error(`MCP-02: live catalog tool name "${name}" must match ${String(TOOL_NAME)}; shorten the app name or turn liveCatalog off.`);
  }
  return names;
}

/** `MCP-22`: `-32601`, its detail pointing to the fix. */
function unknownTool(name: string, deps: MountDeps, scope: ReturnType<ContextFor>): never {
  const envelope = hinted(envelopeFor(new NotFound("tool", name), deps, scope), deps);
  deps.logger.internal("route_not_found", { surface: "mcp", correlation_id: envelope.correlation_id });
  throw new McpProtocolError(JSONRPC_CODES.method_not_found, envelope);
}

/**
 * An unknown-tool or `invalid_input` refusal, the two a host holding an
 * earlier tool list meets, says where the current catalog is: `find_tools`
 * with the live catalog on, a connector refresh with it off.
 */
function hinted(envelope: ProblemDetails, deps: MountDeps): ProblemDetails {
  const catalog = catalogNamesOf(deps);
  const hint =
    envelope.code === "invalid_input"
      ? catalog === undefined
        ? "If the tool changed, ask the person to refresh this connector's tools for its current input schema."
        : `Call \`${catalog.find}\` for the tool's current input schema.`
      : catalog === undefined
        ? "If the tool is new, ask the person to refresh this connector's tools."
        : `Call \`${catalog.find}\` for the tools you can call now.`;
  return { ...envelope, detail: `${envelope.detail} ${hint}` };
}

/**
 * `MCP-05`: the protocol wants `type: "object"` at a schema's root, and a
 * union or an intersection projects as a bare `oneOf`, `anyOf` or `allOf`.
 * Where every member is an object, so is the root. An output object is
 * published open at every depth (`API-15`): a host holding an earlier tool
 * list validates a later result against it, and a closed object would refuse
 * an added field. The input keeps `CAP-06`'s `additionalProperties: false`.
 */
function projectedSchema(schema: CapabilityFields["input"], io: "input" | "output"): Record<string, unknown> {
  const json = z.toJSONSchema(schema, {
    io,
    ...(io === "output"
      ? {
          override: ({ jsonSchema }: { jsonSchema: Record<string, unknown> }) => {
            if (jsonSchema["additionalProperties"] === false) delete jsonSchema["additionalProperties"];
          },
        }
      : {}),
  }) as Record<string, unknown>;
  return json["type"] === undefined && isObjectSchema(json) ? { type: "object", ...json } : json;
}

function isObjectSchema(node: unknown): boolean {
  if (node === null || typeof node !== "object") return false;
  const schema = node as Record<string, unknown>;
  if (schema["type"] !== undefined) return schema["type"] === "object";
  for (const key of ["oneOf", "anyOf", "allOf"]) {
    const members = schema[key];
    if (Array.isArray(members) && members.length > 0) return members.every(isObjectSchema);
  }
  return false;
}

/** `MCP-05`; `MCP-33` for a host file param. */
function toolDefinition(app: string, cap: CapabilityFields, visible: readonly CapabilityFields[], hostFiles: boolean): Tool {
  const fileParams = hostFiles ? hostFileFields(cap) : [];
  return {
    name: toolName(app, cap),
    title: cap.title,
    description: toolDescription(app, cap, visible),
    inputSchema: projectedSchema(cap.input, "input") as unknown as Tool["inputSchema"],
    outputSchema: projectedSchema(cap.output, "output") as unknown as Tool["outputSchema"],
    annotations: annotationsFor(cap.side_effects, cap.invokes_destructive === true),
    ...(fileParams.length === 0 ? {} : { _meta: { [HOST_FILE_PARAMS_META]: fileParams } }),
  };
}

/**
 * `CAP-24`, `CAP-21`, `MCP-25`: a successor is named only where the caller can
 * reach it. `visible` is the caller's catalog, as `tools/list` resolved it.
 * A metric's adds its label, unit, grains and dimensions, then its
 * definition, owner and version, so an agent picks it by what it means.
 */
export function toolDescription(
  app: string,
  cap: CapabilityFields,
  visible: readonly CapabilityFields[],
): string {
  let text = cap.summary;
  if (cap.lifecycle === "deprecated") {
    const successor =
      cap.replaced_by === undefined || !visible.some((seen) => seen.name === cap.replaced_by)
        ? "Deprecated."
        : `Deprecated: use \`${mcpToolName(app, cap.replaced_by)}\`.`;
    text = `${successor} ${text}`;
  }
  // A metric names what an agent picks it by among its neighbours.
  const metric = metricOf(cap);
  if (metric !== undefined) {
    const dimensions = metric.dimensions.length === 0 ? "none" : metric.dimensions.join(", ");
    text =
      `${text}\n\nMetric: "${metric.label}", in ${metric.unit}. Grains: ${metric.grains.join(", ")}. ` +
      `Dimensions: ${dimensions}. At most ${String(metric.cap)} series rows a call.\n` +
      `Definition: ${metric.definition} Owner: ${metric.owner}. Version ${String(metric.version)}.`;
  }
  // `MCP-33`: the upload ticket's use, so a model uploads from its sandbox instead of putting bytes in a call.
  if ((cap as { file_intake?: unknown }).file_intake !== undefined) text = `${text}\n\n${UPLOAD_TOOL_TEXT}`;
  const failures = publishedFailureStates(cap);
  if (failures.length > 0) {
    const lines = failures.map((f) => `\`${f.code}\` (${String(f.status)}): ${f.when}`);
    text = `${text}\n\nFailures: ${lines.join("; ")}.`;
  }
  return text;
}

function invocationFor(
  cap: RegisteredCapability,
  deps: MountDeps,
  scope: ReturnType<ContextFor>,
  surfaceRefusal?: DomainError,
): (rawArgs: unknown, idempotencyKey: string | undefined) => Promise<CallToolResult> {
  return async (rawArgs, idempotencyKey) => {
    const correlation_id = scope.correlation_id ?? deps.newCorrelationId();
    try {
      // No coercion: the protocol carries real JSON (`API-19`).
      const out = await deps.invoke(cap, rawArgs, scope.ctx, {
        correlation_id,
        request_id: deps.newRequestId(),
        surface: "mcp",
        ...(idempotencyKey === undefined ? {} : { idempotency_key: idempotencyKey }),
        ...(surfaceRefusal === undefined ? {} : { surface_refusal: surfaceRefusal }),
      });
      // `MCP-05`: a declared output schema comes back as `structuredContent`.
      return {
        content: [{ type: "text" as const, text: JSON.stringify(out) }],
        structuredContent: out as Record<string, unknown>,
      };
    } catch (err) {
      // `MCP-22`: `error.data` for a protocol error, else the text content.
      const failed = envelopeFor(err, deps, { correlation_id });
      const envelope = failed.code === "invalid_input" ? hinted(failed, deps) : failed;
      const code = protocolCodeFor(envelope);
      if (code !== undefined) throw new McpProtocolError(code, envelope);
      return errorResult(envelope);
    }
  };
}

/** The surface's one failure answer (`ERR-01`); it logs what the surface owns (`OBS-05`). */
function envelopeFor(err: unknown, deps: MountDeps, scope?: { correlation_id?: string }): ProblemDetails {
  return failureAnswer(deps.logger, {
    surface: "mcp",
    err,
    correlation_id: scope?.correlation_id ?? deps.newCorrelationId(),
    typeBaseUri: deps.typeBaseUri,
  }).envelope;
}

/** `MCP-02`, `MCP-05`. Every mcp capability, so the refusal does not depend on who connected. */
function assertProjectable(deps: Pick<McpDeps, "app" | "registry" | "liveCatalog">): void {
  const catalog = catalogNamesOf(deps);
  const fixed = catalog === undefined ? [] : [catalog.find, catalog.read, catalog.write];
  for (const cap of deps.registry.offeredOn("mcp")) {
    const name = toolName(deps.app, cap);
    if (!TOOL_NAME.test(name)) {
      throw new Error(`MCP-02: tool name "${name}" must match ${String(TOOL_NAME)}.`);
    }
    if (fixed.includes(name)) {
      throw new Error(`MCP-02: ${cap.name} projects to "${name}", a live catalog tool's name; rename the capability or turn liveCatalog off.`);
    }
    const input = projectedSchema(cap.input, "input");
    const output = projectedSchema(cap.output, "output");
    if (input["type"] !== "object" || output["type"] !== "object") {
      throw new Error(
        `MCP-05: ${name} needs object input and output schemas; wrap an array under a named key.`,
      );
    }
  }
}

/**
 * `MCP-22`: the envelope travels in the text content alone. A client checks
 * `structuredContent` against the tool's output schema, which a refusal never
 * fits, and would fail the call before its caller read the refusal.
 */
function errorResult(envelope: ProblemDetails): CallToolResult {
  return {
    isError: true,
    content: [{ type: "text" as const, text: JSON.stringify(envelope) }],
  };
}

function lowLevelServer(server: McpServer): Server | undefined {
  const candidate = (server as unknown as { server?: unknown }).server;
  if (
    candidate !== null &&
    typeof candidate === "object" &&
    typeof (candidate as { setRequestHandler?: unknown }).setRequestHandler === "function"
  ) {
    return candidate as Server;
  }
  return undefined;
}

/** `MCP-17`: from config, so it cannot drift; served unauthenticated before a client can sign in. */
export function protectedResourceMetadata(config: {
  resource: string;
  kernelIssuer: string;
  scopesSupported: readonly string[];
}): {
  resource: string;
  authorization_servers: string[];
  scopes_supported: string[];
  bearer_methods_supported: string[];
} {
  return {
    resource: config.resource,
    authorization_servers: [config.kernelIssuer],
    scopes_supported: [...config.scopesSupported].sort(),
    bearer_methods_supported: ["header"],
  };
}
