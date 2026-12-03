/**
 * `no-hand-mounted-surface` (`CAP-13`): in a surface, nothing registers a
 * route, a tool or a request handler but the library's mounts. `mountRest`,
 * `mountMcp`, `runJob` and `runCli` walk the registry, so what they serve
 * runs the one pipeline (`MCP-08`), carries the annotations the descriptor
 * derives (`MCP-03`), deduplicates in step 4a (`API-13`) and declares a `GET`
 * uncacheable (`API-18`). A handler registered beside them has none of it.
 *
 * The one exception is a path the app's "Non-capability paths" table names
 * (`SEC-01a`): the `allow` option, built from that table by
 * `nonCapabilityPaths`, beside the three paths the contract's own table
 * gives every app.
 *
 * `SHAPES` is the whole list of the member calls that register and the
 * classes whose construction does; a further forbidden shape is one more
 * entry and its rule ids in `enforces`.
 *
 * The agent surface's transport is the library's too (`mcpHttpHandler`), so
 * the `401` that names the resource metadata (`MCP-06`), the `Origin`
 * refusal (`MCP-16b`) and the session id's binding (`MCP-20`) are not an
 * app's to write. Anywhere in an app's source outside its tests, a surface
 * or not: an SDK transport class, its bearer middleware and a third-party
 * MCP server module (`MCP_MODULES`) are neither imported as values,
 * constructed nor mentioned; nothing is connected to an MCP server the file
 * places, a field it is held on included; and in a file that shows itself
 * an MCP one (it imports the SDK or such a module, mounts, or names a
 * transport class) `handleRequest` and `handlePostMessage` are not
 * mentioned. `queue.handleRequest(job)` in any other file is no transport.
 *
 * In a surface, what `mcpHttpHandler` returns is called only as the whole
 * answer of a function handed its own first parameter, or a member of it
 * (`(c) => mcp(c.req.raw)`), and is otherwise only passed, returned or
 * exported: a condition, a wrapper that reads or changes the answer, an
 * alias, a second handler in its route's call and another registration on
 * its path are refused. Outside the kernel (`kernel`), an app's surface names no
 * `WWW-Authenticate` header and does not import `wwwAuthenticate`: the
 * handler sends the agent surface's, and the kernel's token endpoint is the
 * one other sender.
 *
 * A call is judged by its receiver. The file places a receiver as a router or
 * an MCP server when it constructs it from the framework or the SDK, types
 * it as one, hands it to `mountRest` or `mountMcp`, or derives it from one
 * (`.basePath()`, `.route()`, `server.server`). On a placed receiver every
 * shape is a registration, and one whose path is not a string literal, whose
 * arguments are spread or whose member is computed is refused as undecided.
 * On any other receiver only a call that reads as a registration on its face
 * is refused: a literal rooted path with a function for its last argument.
 * `sessions.put(id, session)` and `axios.get("/v1/firms", config)` are
 * neither.
 *
 * Beyond calls, a surface is refused: any mention of an SDK registration
 * member (`registerTool`, `addTool`, `setRequestHandler`,
 * `fallbackRequestHandler`), read or destructured, so an alias cannot carry
 * it; a `serve()` given a `routes` table or a `fetch` written in place; an
 * exported `GET`, `POST` and the like, which a file router mounts; and the
 * `Idempotency-Key` header's name, which only the mounts read (`API-13`).
 *
 * Elsewhere in an app's source (`app`), the SDK's server import and the same
 * registration members are refused: a tool registered one directory over is
 * as hand-mounted.
 *
 * A test file is read nowhere, a surface's own included (`src/surfaces/*.test.ts`):
 * a route, a registration or a transport planted in one is a fixture.
 *
 * An adapter that is itself a mount is named in `mounts` with its reason and
 * is not read: the library's own, and an app's UI adapter (`CAP-13a`).
 *
 * Not caught, of a transport: an agent endpoint answered whole on an allowed
 * path with no SDK and no library handler (`MCP-06a`); one written with no
 * SDK class and connected to a server the file cannot place; a class name
 * the file computes, or one a module outside the app's source renamed; an
 * MCP module `MCP_MODULES` does not list; `handleRequest` on a transport
 * another module made, in a file with no other MCP sign; a handler built in
 * one file and wrapped in another, or wrapped by middleware that passes the
 * request on; a `WWW-Authenticate` name the file computes.
 *
 * Not caught: a route registered outside `src/surfaces/**` on an app object
 * a surface hands out; on a receiver the file cannot place (an untyped
 * parameter, an import from the app's own module), a registration whose
 * handler is not a function this file shows, or whose path is not a rooted
 * literal; a verb destructured off its receiver; a `fetch` handler passed to
 * `serve` by name; a `use` handler passed by name, or one that answers and
 * still calls `next`; a duplicate dropped on another header's value. The
 * handler of an allowed path is not read (`SEC-01`, `API-18a`).
 */

import type { JSONSchema, TSESLint, TSESTree } from "@typescript-eslint/utils";
import { createRule } from "../create-rule.js";
import { namesPackage } from "../app-code.js";
import { keyOf, memberOf, nameOf, textOf } from "../ast.js";
import { importVisitor, valueNames } from "../imports.js";
import { classifyFile, located, matchesFile } from "../layout.js";
import { matchesAny } from "../paths.js";
import { cite } from "../../cite.js";
import { CORE_NON_CAPABILITY_PATHS } from "../../non-capability-paths.js";
import { DEFAULT_FRAMEWORKS } from "./no-framework-import-below-surfaces.js";

interface Named {
  /** What the code registers, and the mount that owns it. */
  what: string;
  instead: string;
  rules: readonly string[];
  /** The message, where the registration's does not say it. */
  message?: "transport" | "altered" | "challenge";
}

interface Shape extends Named {
  /** The member names that make the registration. */
  methods: readonly string[];
  /** Fewer arguments than this is another method of the same name (`map.get(key)`). */
  min: number;
  /** The index of the path argument, for a registration the allowlist can permit. */
  path?: number;
  /** Any mention of the member is refused, so an alias cannot carry it. */
  reference?: boolean;
  /** Only a handler that never passes the request on registers a route (`use`). */
  terminal?: boolean;
  /** Exported names: constructing one, or importing it as a value, is refused. */
  constructs?: boolean;
  /** A mention is refused only in a file that shows itself an MCP one: the name is common elsewhere (`queue.handleRequest`). */
  mcp?: boolean;
  /** Refused only on a receiver the file places: the name is common elsewhere (`pool.connect`). */
  placed?: boolean;
}

const REST: Named = { what: "an HTTP route", instead: "mountRest", rules: ["CAP-13"] };
const TOOL: Named = { what: "an MCP tool", instead: "mountMcp", rules: ["CAP-13", "MCP-03", "MCP-08"] };
const HANDLER: Named = { what: "an MCP request handler", instead: "mountMcp", rules: ["CAP-13", "MCP-08"] };
const TRANSPORT: Named = { what: "an MCP transport", instead: "mcpHttpHandler", rules: ["MCP-06", "MCP-16b", "MCP-20"], message: "transport" };
const ALTERED: Named = { ...TRANSPORT, what: "the agent path's answer", message: "altered" };
const CHALLENGE: Named = { what: "the WWW-Authenticate header", instead: "mcpHttpHandler", rules: ["MCP-06"], message: "challenge" };
const DEDUP: Named = { what: "the Idempotency-Key header", instead: "mountRest", rules: ["API-13"] };

const VERBS = ["get", "post", "put", "patch", "delete", "options", "head", "all"];

const SHAPES: readonly Shape[] = [
  { ...REST, methods: VERBS, min: 1, path: 0 },
  { ...REST, methods: ["on"], min: 3, path: 1 },
  { ...REST, methods: ["route", "mount"], min: 2, path: 0 },
  { ...REST, methods: ["use"], min: 1, terminal: true },
  { ...REST, what: "an HTTP fallback handler", methods: ["notFound", "onError"], min: 1 },
  { ...TOOL, methods: ["registerTool", "addTool"], min: 0, reference: true },
  { ...TOOL, methods: ["tool"], min: 2 },
  { ...HANDLER, methods: ["setRequestHandler", "fallbackRequestHandler"], min: 0, reference: true },
  {
    ...TRANSPORT,
    methods: ["StreamableHTTPServerTransport", "WebStandardStreamableHTTPServerTransport", "SSEServerTransport", "StdioServerTransport", "InMemoryTransport", "requireBearerAuth"],
    min: 0,
    reference: true,
    constructs: true,
  },
  { ...TRANSPORT, what: "an MCP transport's request handling", methods: ["handleRequest", "handlePostMessage"], min: 0, mcp: true },
  { ...TRANSPORT, what: "a transport connected to an MCP server", methods: ["connect"], min: 1, placed: true },
];

/** The framework and SDK exports that are, or make, a router or an MCP server. */
const ROUTER_EXPORTS = ["Hono", "OpenAPIHono", "Router", "Express", "Application", "FastifyInstance", "Koa", "McpServer", "Server"];
/** The modules whose default export makes a router when called or constructed. */
const ROUTER_MODULES = ["express", "fastify", "koa", "@koa/router", "restify", "polka", "connect"];
const SDK = ["@modelcontextprotocol/sdk", "@modelcontextprotocol/sdk/**"];
const SDK_SERVER = ["@modelcontextprotocol/sdk/server/**"];
/** Third-party modules that are an MCP server's HTTP side: each serves, authenticates or holds sessions itself. */
const MCP_MODULES = ["mcp-handler", "mcp-handler/**", "agents/mcp", "@hono/mcp", "@hono/mcp/**"];
/** The library's handler for the agent path, and what the file shows by naming a mount. */
const HTTP_HANDLER = "mcpHttpHandler";
/** A call on a router that returns a router. */
const CHAINED = [...VERBS, "on", "route", "mount", "use", "basePath", "notFound", "onError"];
const MOUNTS = ["mountRest", "mountMcp"];
/** What a file router mounts by its export name. */
const METHOD_EXPORTS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];

const shapeOf = (name: string | undefined): Shape | undefined =>
  name === undefined ? undefined : SHAPES.find((shape) => shape.methods.includes(name));

const cites = (named: Named): string => named.rules.map((id) => cite(id)).join(", ");

type Argument = TSESTree.CallExpressionArgument;
type Variable = TSESLint.Scope.Variable;
type Inline = TSESTree.ArrowFunctionExpression | TSESTree.FunctionExpression;

const isInline = (node: TSESTree.Node | undefined): node is Inline =>
  node?.type === "ArrowFunctionExpression" || node?.type === "FunctionExpression";

/** A literal, an object or an array is never a handler; anything else may be one. */
const mayBeHandler = (node: Argument): boolean =>
  !["Literal", "TemplateLiteral", "ObjectExpression", "ArrayExpression", "UnaryExpression", "BinaryExpression"].includes(node.type);

/** The literal path or paths of an argument; undefined when any part is computed. */
function staticPaths(node: Argument): string[] | undefined {
  if (node.type !== "ArrayExpression") {
    const one = textOf(node);
    return one === undefined ? undefined : [one];
  }
  const all = node.elements.map((element) => textOf(element));
  return all.every((path): path is string => path !== undefined) ? all : undefined;
}

const isRooted = (path: string): boolean => path.startsWith("/") || path === "*";

type Options = [
  {
    surfaces?: string[];
    app: string[];
    mounts: { files: string; reason: string }[];
    allow: { path: string; reason: string }[];
    kernel?: string[];
  },
];
type MessageIds = "route" | "undecided" | "registration" | "transport" | "altered" | "challenge" | "dedup" | "sdk";

const reasoned = (key: string): JSONSchema.JSONSchema4 => ({
  type: "array",
  items: {
    type: "object",
    properties: { [key]: { type: "string", minLength: 1 }, reason: { type: "string", minLength: 1 } },
    required: [key, "reason"],
    additionalProperties: false,
  },
});

export default createRule<Options, MessageIds>({
  name: "no-hand-mounted-surface",
  meta: {
    type: "problem",
    docs: {
      description:
        "A surface registers no route, tool or request handler outside mountRest, mountMcp and the job and CLI mounts, except a path the app's Non-capability paths table names, and reads no Idempotency-Key header; no other app source imports the MCP SDK's server or registers a tool; no app source constructs, imports or drives an MCP transport, a third-party MCP server module or the SDK's bearer middleware, or connects a transport to a server; a surface calls what mcpHttpHandler returns only as a function's whole answer on that function's own request, gives its route no other handler, and outside the kernel names no WWW-Authenticate header: the transport is the library's. What the mounts then do is held by the library's tests: packages/capability/test/surfaces.test.ts (the annotations, the cache declaration), idempotency.test.ts and idempotency-identity.test.ts (step 4a, the key's grammar, the effective principal) and mcp-real-transport.test.ts (raw arguments reach the pipeline; every request's token is verified and a failure is the 401 naming the resource metadata; a foreign Origin is 403; a session id is random, bound to its principal and never authentication).",
      enforces: ["CAP-13", "API-13", "API-18", "MCP-03", "MCP-06", "MCP-08", "MCP-16b", "MCP-20", "SEC-01a"],
    },
    messages: {
      route:
        'A surface must not register the route {{path}} by hand. mountRest mounts every capability\'s route by walking the registry; any other path is a row of the app\'s "Non-capability paths" table, read into this rule\'s allow option: {{rule}}.',
      undecided:
        "This registers {{what}} the lint cannot read ({{call}}): its path is not a string literal, its arguments are spread, or the member is computed or taken off its receiver. Mount through {{instead}}, or write the call plainly with a literal path the app's \"Non-capability paths\" table names: {{rule}}.",
      registration:
        "App code must not register {{what}} by hand ({{call}}). {{instead}} registers every one by walking the registry, so each runs the one pipeline: {{rule}}.",
      transport:
        "App code must not build or drive {{what}} by hand ({{call}}). {{instead}} serves the agent surface over HTTP: it verifies every request's token, answers the 401 that names the resource metadata, refuses a foreign Origin and binds a session id to its principal: {{rule}}.",
      altered:
        "The agent path answers with what mcpHttpHandler returns, unaltered ({{call}}): call it only as the whole answer of a function handed that function's own request, and give its route no other handler. A condition, a wrapper that reads or changes the answer, an alias or a second handler on the path is a transport of the app's own: {{rule}}.",
      challenge:
        "A surface must not set {{what}} ({{call}}). {{instead}} answers the agent surface's 401 with it; the one other sender is the kernel's token endpoint, whose files the kernel option names: {{rule}}.",
      dedup:
        "A surface must not read the Idempotency-Key header. The mounts carry it to pipeline step 4a, the one place a repeat is deduplicated: {{rule}}.",
      sdk:
        "Only a surface imports the MCP SDK's server ('{{source}}'), and only to hand it to mountMcp, which registers every tool by walking the registry: {{rule}}.",
    },
    schema: [
      {
        type: "object",
        properties: {
          surfaces: { type: "array", items: { type: "string" } },
          app: { type: "array", items: { type: "string" } },
          mounts: reasoned("files"),
          allow: reasoned("path"),
          kernel: { type: "array", items: { type: "string" } },
        },
        additionalProperties: false,
      },
    ],
  },
  defaultOptions: [{ app: ["**/apps/*/src/**"], mounts: [], allow: [] }],
  create(context, [options]) {
    const here = classifyFile(context);
    const inSurface = located(context, options.surfaces, here.layer === "surface");
    if (matchesFile(context, options.mounts.map((mount) => mount.files))) return {};
    if (here.isTest) return {};
    if (!inSurface && !matchesFile(context, options.app)) return {};

    const source = context.sourceCode;
    const text = (node: TSESTree.Node): string => source.getText(node).split("\n")[0]?.slice(0, 60) ?? "";
    const refuse = (node: TSESTree.Node, named: Named, call: TSESTree.Node = node): void => {
      context.report({ node, messageId: named.message ?? "registration", data: { what: named.what, instead: named.instead, call: text(call), rule: cites(named) } });
    };

    const variableOf = (node: TSESTree.Identifier): Variable | undefined => {
      let scope: TSESLint.Scope.Scope | null = source.getScope(node);
      while (scope !== null) {
        const found = scope.set.get(node.name);
        if (found !== undefined) return found;
        scope = scope.upper;
      }
      return undefined;
    };

    /** A member's name: written, quoted, or a constant this file gives a string. */
    const memberName = (node: TSESTree.MemberExpression): string | undefined => {
      const written = memberOf(node);
      if (written !== undefined || !node.computed || node.property.type !== "Identifier") return written;
      const definition = variableOf(node.property)?.defs[0];
      const constant = definition?.parent?.type === "VariableDeclaration" && definition.parent.kind === "const";
      return constant && definition.node.type === "VariableDeclarator" ? textOf(definition.node.init) : undefined;
    };

    /** Whether the file shows itself an MCP one, and the mentions refused only if it does. */
    let mcpFile = false;
    const mentions: { node: TSESTree.Node; shape: Shape }[] = [];
    const mention = (node: TSESTree.Node, shape: Shape | undefined): void => {
      if (shape?.constructs === true) mcpFile = true;
      if (shape?.reference === true) refuse(node, shape);
      else if (shape?.mcp === true) mentions.push({ node, shape });
    };
    /** The members named by a shape refused only on a placed receiver, read at the end. */
    const members: TSESTree.MemberExpression[] = [];

    // The registration members, wherever in the app they are mentioned.
    const references = {
      MemberExpression(node: TSESTree.MemberExpression) {
        const shape = shapeOf(memberName(node));
        mention(node, shape);
        if (shape?.placed === true) members.push(node);
      },
      // `const { registerTool } = server`.
      Property(node: TSESTree.Property) {
        if (node.parent.type !== "ObjectPattern") return;
        mention(node, shapeOf(keyOf(node)));
      },
      // `new StreamableHTTPServerTransport()`, under whatever name it was imported.
      NewExpression(node: TSESTree.NewExpression) {
        if (node.callee.type !== "Identifier") return;
        const definition = variableOf(node.callee)?.defs[0];
        const imported = definition?.type === "ImportBinding" && definition.node.type === "ImportSpecifier" && definition.node.imported.type === "Identifier" ? definition.node.imported.name : undefined;
        const shape = shapeOf(imported) ?? shapeOf(node.callee.name);
        if (shape?.constructs !== true) return;
        mcpFile = true;
        refuse(node, shape, node.callee);
      },
    };
    /** A transport class brought in as a value, or passed on: the import is the first step of building one. */
    const transportImports = importVisitor(({ source: from, node, typeOnly }) => {
      const thirdParty = matchesAny(from, MCP_MODULES);
      if (thirdParty || matchesAny(from, SDK)) mcpFile = true;
      if (thirdParty && !typeOnly) return refuse(node, { ...TRANSPORT, what: `an MCP server module ('${from}')` });
      // Out of a surface the SDK's server is refused whole, below.
      if (typeOnly || !matchesAny(from, SDK) || (!inSurface && matchesAny(from, SDK_SERVER))) return;
      const names = valueNames(node);
      // `export * from` the SDK's server hands every class on unread.
      if (names === undefined) {
        if (node.type === "ExportAllDeclaration" && matchesAny(from, SDK_SERVER)) refuse(node, TRANSPORT);
        return;
      }
      for (const name of names) {
        const shape = shapeOf(name);
        if (shape?.constructs === true) refuse(node, shape);
      }
    });

    const allowed = new Set([...CORE_NON_CAPABILITY_PATHS, ...options.allow].map((entry) => entry.path));
    /** The local names of the framework's and the SDK's router and server exports. */
    const routerNames = new Set<string>();
    const placed = new Set<Variable>();
    const declared: { variable: Variable; init: TSESTree.Expression }[] = [];
    /** The member names the file holds a router or server on: `this.server = new McpServer()`. */
    const placedFields = new Set<string>();
    const assigned: { name: string; init: TSESTree.Node }[] = [];
    const calls: TSESTree.CallExpression[] = [];
    /** What `mcpHttpHandler` returned, by the name the file gives it. */
    const handlers = new Set<Variable>();

    const typedAsRouter = (node: TSESTree.Node): boolean => {
      const annotation = (node as { typeAnnotation?: TSESTree.TSTypeAnnotation }).typeAnnotation?.typeAnnotation;
      if (annotation?.type !== "TSTypeReference") return false;
      let name: TSESTree.EntityName = annotation.typeName;
      while (name.type === "TSQualifiedName") name = name.left;
      return name.type === "Identifier" && routerNames.has(name.name);
    };

    /** Whether the file shows the expression to be a router or an MCP server. */
    const derives = (node: TSESTree.Node): boolean => {
      switch (node.type) {
        case "Identifier": {
          const variable = variableOf(node);
          return variable !== undefined && placed.has(variable);
        }
        case "TSAsExpression":
        case "TSNonNullExpression":
        case "ChainExpression":
          return derives(node.expression);
        case "AwaitExpression":
          return derives(node.argument);
        // The SDK's low-level server, and a field the file holds one on.
        case "MemberExpression": {
          const name = memberName(node);
          return (name === "server" && derives(node.object)) || (name !== undefined && placedFields.has(name));
        }
        case "NewExpression":
        case "CallExpression": {
          let callee: TSESTree.Node = node.callee;
          if (callee.type === "MemberExpression" && node.type === "CallExpression") {
            const name = memberName(callee);
            if (name !== undefined && CHAINED.includes(name) && derives(callee.object)) return true;
          }
          // `express.Router()`.
          while (callee.type === "MemberExpression") callee = callee.object;
          return callee.type === "Identifier" && routerNames.has(callee.name) && variableOf(callee)?.defs[0]?.type === "ImportBinding";
        }
        default:
          return false;
      }
    };

    /** An inline function, or a name this file gives a function. */
    const isFunctionValued = (node: Argument | undefined): boolean => {
      if (isInline(node)) return true;
      if (node?.type !== "Identifier") return false;
      const definition = variableOf(node)?.defs[0];
      if (definition === undefined) return false;
      return definition.type === "FunctionName" || (definition.node.type === "VariableDeclarator" && isInline(definition.node.init ?? undefined));
    };

    /** A `use` handler that takes no `next`, or never mentions the one it takes. */
    const isTerminal = (node: Argument): boolean => {
      if (!isInline(node)) return false;
      const next = node.params[1];
      if (next === undefined) return true;
      if (next.type !== "Identifier") return false;
      return source.getDeclaredVariables(node).find((variable) => variable.name === next.name)?.references.length === 0;
    };

    const undecided = (node: TSESTree.Node, callee: TSESTree.Node, named: Named): void => {
      context.report({ node, messageId: "undecided", data: { what: named.what, instead: named.instead, call: text(callee), rule: cites(named) } });
    };
    const route = (node: TSESTree.Node, path: string, named: Named): void => {
      if (!allowed.has(path)) context.report({ node, messageId: "route", data: { path, rule: cites(named) } });
    };

    /** A route registration on a router: each path the allowlist does not name, or the call when a path cannot be read. */
    const judgeRoute = (node: TSESTree.CallExpression, named: Named, at: number): void => {
      const pathArgument = node.arguments[at];
      if (pathArgument === undefined) return;
      const handlers = node.arguments.slice(at + 1);
      // `app.get(handler)` answers every path.
      if (isInline(pathArgument)) return route(node, "*", named);
      if (!handlers.some(mayBeHandler)) return;
      const paths = staticPaths(pathArgument);
      if (paths === undefined) return undecided(node, node.callee, named);
      for (const path of paths) route(node, isRooted(path) ? path : `/${path}`, named);
    };

    const judge = (node: TSESTree.CallExpression): void => {
      const callee = node.callee;
      if (callee.type !== "MemberExpression") return;
      const name = memberName(callee);
      const router = derives(callee.object);
      const spread = node.arguments.some((argument) => argument.type === "SpreadElement");
      const last = node.arguments.at(-1);
      const literal = node.arguments.map((argument) => textOf(argument));
      /** Reads as a route on its face, whatever the receiver: a rooted literal path, a function last. */
      const faceRoute = (at: number): boolean => literal[at] !== undefined && isRooted(literal[at]) && node.arguments.length > at + 1 && isFunctionValued(last);

      if (name === undefined) {
        // `app[method](path, handler)`: on a router the member decides, so it is refused unread.
        if (!inSurface) return;
        if (router) undecided(node, callee, REST);
        else if (faceRoute(0)) route(node, literal[0] ?? "", REST);
        return;
      }
      if (["call", "apply", "bind"].includes(name) && callee.object.type === "MemberExpression") {
        const taken = shapeOf(memberName(callee.object));
        if (taken === undefined || taken.reference === true || !derives(callee.object.object)) return;
        if (taken.placed === true) refuse(node, taken, callee.object);
        else if (inSurface) undecided(node, callee.object, taken);
        return;
      }
      const shape = shapeOf(name);
      if (shape === undefined || shape.reference === true || node.arguments.length < shape.min) return;
      // `server.connect(transport)`: the server is the file's, whatever is handed to it.
      if (shape.placed === true) {
        if (router) refuse(node, shape, callee);
        return;
      }
      if (!inSurface) return;

      if (router) {
        if (spread) return undecided(node, callee, shape);
        if (shape.path !== undefined) return judgeRoute(node, shape, shape.path);
        if (shape.terminal === true && !node.arguments.some(isTerminal)) return;
        return refuse(node, shape, callee);
      }
      if (spread) return;
      if (shape.path !== undefined) {
        if (faceRoute(shape.path)) route(node, literal[shape.path] ?? "", shape);
      } else if (shape.terminal === true) {
        if (literal[0] !== undefined && isRooted(literal[0]) && node.arguments.some(isTerminal)) refuse(node, shape, callee);
      } else if (isFunctionValued(last) && (shape.what !== TOOL.what || literal[0] !== undefined)) {
        refuse(node, shape, callee);
      }
    };

    const place = (node: TSESTree.Node | undefined): void => {
      const variable = node?.type === "Identifier" ? variableOf(node) : undefined;
      if (variable !== undefined) placed.add(variable);
    };
    const params = (node: TSESTree.FunctionDeclaration | Inline): void => {
      for (const param of node.params) {
        const target = param.type === "AssignmentPattern" ? param.left : param.type === "TSParameterProperty" ? param.parameter : param;
        if (target.type === "Identifier" && typedAsRouter(target)) placed.add(source.getDeclaredVariables(node).find((variable) => variable.name === target.name) as Variable);
      }
    };
    const exported = (node: TSESTree.Node, name: string): void => {
      if (METHOD_EXPORTS.includes(name)) refuse(node, { ...REST, what: `the route handler ${name}, which a file router mounts` });
    };
    // An app's surface: a package's own token endpoint (the local stand-in provider's) is no app's.
    const isKernel = located(context, options.kernel, here.kernel) || !matchesFile(context, options.app);
    const header = (node: TSESTree.Node, value: unknown): void => {
      if (typeof value !== "string") return;
      if (value.toLowerCase() === "idempotency-key") context.report({ node, messageId: "dedup", data: { rule: cites(DEDUP) } });
      if (value.toLowerCase() === "www-authenticate" && !isKernel) refuse(node, CHALLENGE);
    };

    const taken: { pattern: TSESTree.ObjectPattern; init: TSESTree.Expression }[] = [];
    function calleeName(node: TSESTree.CallExpression): string | undefined {
      const callee = node.callee;
      return callee.type === "MemberExpression" ? memberName(callee) : nameOf(callee);
    }

    /** The function a node sits in, if any. */
    const enclosing = (node: TSESTree.Node): TSESTree.FunctionDeclaration | Inline | undefined => {
      for (let at: TSESTree.Node | null | undefined = node.parent; at != null; at = at.parent) {
        if (at.type === "FunctionDeclaration" || isInline(at)) return at;
      }
      return undefined;
    };

    /** `mcp(c.req.raw)` as the whole answer of the function it sits in, handed that function's own first parameter. */
    const passesThrough = (call: TSESTree.CallExpression): boolean => {
      const inside = enclosing(call);
      const first = inside?.params[0];
      if (inside === undefined || first?.type !== "Identifier" || call.arguments.length !== 1) return false;
      let handed: TSESTree.Node | undefined = call.arguments[0];
      while (handed?.type === "MemberExpression" && !handed.computed) handed = handed.object;
      if (handed?.type !== "Identifier" || handed.name !== first.name || variableOf(handed)?.defs[0]?.node !== inside) return false;
      const answer: TSESTree.Node = call.parent.type === "AwaitExpression" ? call.parent : call;
      if (inside.body === answer) return true;
      const only = inside.body.type === "BlockStatement" && inside.body.body.length === 1 ? inside.body.body[0] : undefined;
      return only?.type === "ReturnStatement" && only.argument === answer;
    };

    /** The literal rooted paths among a call's arguments. */
    const pathsOf = (call: TSESTree.CallExpression): string[] =>
      call.arguments.flatMap((argument) => staticPaths(argument) ?? []).filter(isRooted);

    /** `MCP-06a`, as far as one file shows it: the handler's answer reaches its route unaltered and alone. */
    const judgeHandler = (handler: Variable): void => {
      const routes: TSESTree.CallExpression[] = [];
      for (const reference of handler.references) {
        const id = reference.identifier as TSESTree.Identifier;
        const parent = id.parent;
        if (reference.init === true || parent.type === "ExportSpecifier" || parent.type === "ReturnStatement") continue;
        if (parent.type !== "CallExpression") {
          refuse(id, ALTERED, parent);
          continue;
        }
        // Passed as it is, or called as the whole answer of the function handed to a route.
        const calledHere = parent.callee === id;
        if (calledHere && !passesThrough(parent)) {
          refuse(parent, ALTERED);
          continue;
        }
        const inside = calledHere ? enclosing(parent) : undefined;
        const route = calledHere ? (inside !== undefined && inside.parent.type === "CallExpression" ? inside.parent : undefined) : parent;
        if (route === undefined || route.callee.type !== "MemberExpression") continue;
        routes.push(route);
        // One handler: the path, a method, and this.
        if (route.arguments.filter(mayBeHandler).length > 1) refuse(route, ALTERED, route.callee);
      }
      const paths = new Set(routes.flatMap(pathsOf));
      for (const call of calls) {
        if (routes.includes(call) || call.callee.type !== "MemberExpression" || shapeOf(memberName(call.callee)) === undefined) continue;
        if (pathsOf(call).some((path) => paths.has(path))) refuse(call, ALTERED, call.callee);
      }
    };

    /** Both visitors of a node type run, the first map's first. */
    const merged = (...maps: Record<string, (node: never) => void>[]): Record<string, (node: never) => void> => {
      const out: Record<string, (node: never) => void> = {};
      for (const map of maps) {
        for (const [type, visit] of Object.entries(map)) {
          const prior = out[type];
          out[type] = prior === undefined ? visit : (node: never) => (prior(node), visit(node));
        }
      }
      return out;
    };

    /** What places a receiver, read in a surface and out of one. */
    const placement = {
      ImportDeclaration(node: TSESTree.ImportDeclaration) {
        const from = node.source.value;
        if (!namesPackage([...DEFAULT_FRAMEWORKS, ...SDK], from)) return;
        for (const specifier of node.specifiers) {
          const named = specifier.type === "ImportSpecifier" && specifier.imported.type === "Identifier" && ROUTER_EXPORTS.includes(specifier.imported.name);
          if (named || (specifier.type !== "ImportSpecifier" && ROUTER_MODULES.includes(from))) routerNames.add(specifier.local.name);
        }
      },
      VariableDeclarator(node: TSESTree.VariableDeclarator) {
        // `const { connect } = server`.
        if (node.id.type === "ObjectPattern" && node.init !== null) taken.push({ pattern: node.id, init: node.init });
        if (node.id.type !== "Identifier") return;
        const variable = source.getDeclaredVariables(node)[0];
        if (variable === undefined) return;
        if (typedAsRouter(node.id)) placed.add(variable);
        if (node.init !== null) declared.push({ variable, init: node.init });
        if (node.init?.type === "CallExpression" && calleeName(node.init) === HTTP_HANDLER) handlers.add(variable);
      },
      AssignmentExpression(node: TSESTree.AssignmentExpression) {
        const name = node.left.type === "MemberExpression" ? memberName(node.left) : undefined;
        if (name !== undefined) assigned.push({ name, init: node.right });
      },
      PropertyDefinition(node: TSESTree.PropertyDefinition) {
        const name = keyOf(node);
        if (name === undefined) return;
        if (typedAsRouter(node)) placedFields.add(name);
        if (node.value !== null) assigned.push({ name, init: node.value });
      },
      TSParameterProperty(node: TSESTree.TSParameterProperty) {
        const target = node.parameter.type === "AssignmentPattern" ? node.parameter.left : node.parameter;
        if (target.type === "Identifier" && typedAsRouter(target)) placedFields.add(target.name);
      },
      Property(node: TSESTree.Property) {
        const name = keyOf(node);
        if (node.parent.type !== "ObjectExpression" || name === undefined) return;
        assigned.push({ name, init: node.value });
      },
      FunctionDeclaration: params,
      FunctionExpression: params,
      ArrowFunctionExpression: params,
      CallExpression(node: TSESTree.CallExpression) {
        calls.push(node);
        const name = calleeName(node);
        if (name !== undefined && MOUNTS.includes(name)) place(node.arguments[0]);
        if (name !== undefined && [...MOUNTS, HTTP_HANDLER].includes(name)) mcpFile = true;
      },
      "Program:exit"() {
        // A router assigned from a router, or held on a field, to any depth.
        for (let grew = true; grew; ) {
          grew = false;
          for (const { variable, init } of declared) {
            if (!placed.has(variable) && derives(init)) {
              placed.add(variable);
              grew = true;
            }
          }
          for (const { name, init } of assigned) {
            if (!placedFields.has(name) && derives(init)) {
              placedFields.add(name);
              grew = true;
            }
          }
        }
        for (const call of calls) judge(call);
        // `const connect = server.connect`: the member taken off a placed receiver, to call later.
        for (const member of members) {
          const shape = shapeOf(memberName(member));
          const parent = member.parent;
          const called = parent.type === "CallExpression" && parent.callee === member;
          const applied = parent.type === "MemberExpression" && parent.object === member && parent.parent.type === "CallExpression" && parent.parent.callee === parent;
          if (shape !== undefined && !called && !applied && derives(member.object)) refuse(member, shape);
        }
        for (const { pattern, init } of taken) {
          if (!derives(init)) continue;
          for (const property of pattern.properties) {
            const shape = shapeOf(keyOf(property));
            if (shape?.placed === true) refuse(property, shape);
          }
        }
        if (mcpFile) for (const { node, shape } of mentions) refuse(node, shape);
        if (inSurface) for (const handler of handlers) judgeHandler(handler);
      },
    } as Record<string, (node: never) => void>;

    if (!inSurface) {
      const sdk = importVisitor(({ source: from, node, typeOnly }) => {
        if (typeOnly || valueNames(node)?.length === 0 || !matchesAny(from, SDK_SERVER)) return;
        context.report({ node, messageId: "sdk", data: { source: from, rule: cites(TOOL) } });
      });
      return merged(sdk, transportImports, references as Record<string, (node: never) => void>, placement);
    }

    const surface = {
      // The library's builder of the header, brought into a surface that is not the kernel's.
      ImportSpecifier(node: TSESTree.ImportSpecifier) {
        const name = node.imported.type === "Identifier" ? node.imported.name : node.imported.value;
        if (name === "wwwAuthenticate" && node.importKind !== "type" && !isKernel) refuse(node, CHALLENGE);
      },
      // `Bun.serve({ routes })`, and a `fetch` written in place.
      CallExpression(node: TSESTree.CallExpression) {
        const callee = node.callee;
        const name = calleeName(node);
        const first = node.arguments[0];
        if (name !== "serve" || first?.type !== "ObjectExpression") return;
        for (const property of first.properties) {
          if (property.type !== "Property") continue;
          const key = keyOf(property);
          const written = key === "routes" || (key === "fetch" && isInline(property.value));
          if (written) refuse(property, { ...REST, what: "a request handler" }, callee);
        }
      },
      ExportNamedDeclaration(node: TSESTree.ExportNamedDeclaration) {
        const declaration = node.declaration;
        if (declaration?.type === "FunctionDeclaration" && declaration.id !== null) exported(node, declaration.id.name);
        if (declaration?.type === "VariableDeclaration") {
          for (const declarator of declaration.declarations) if (declarator.id.type === "Identifier") exported(node, declarator.id.name);
        }
        for (const specifier of node.specifiers) exported(node, specifier.exported.type === "Identifier" ? specifier.exported.name : specifier.exported.value);
      },
      Literal(node: TSESTree.Literal) {
        header(node, node.value);
      },
      TemplateElement(node: TSESTree.TemplateElement) {
        header(node, node.value.cooked);
      },
    } as Record<string, (node: never) => void>;

    return merged(references as Record<string, (node: never) => void>, transportImports, placement, surface);
  },
});
