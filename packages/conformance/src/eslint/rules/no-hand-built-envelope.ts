/**
 * `no-hand-built-envelope` (`CAP-11`): a handler throws, and the pipeline maps
 * the error to a code, writes the failure row and shapes the response. An
 * envelope built by hand reaches the caller with no row behind it. In an
 * app, outside tests, this reports:
 *
 * - a problem body as an object literal. A candidate has `title` and `status`
 *   with `type`, `detail`, `code` or `correlation_id`; it is a problem body
 *   when its `status` is a number from 400, when the response call it is the
 *   body of (`new Response`, `.json`, `.body`, `.send`, `.text`, `.end`,
 *   `.write`, through `JSON.stringify` or a local constant or not) carries
 *   an error status or the problem content type, or when its `type` is a URI
 *   beside `detail`, `instance` or `code`. A logger call's fields are never
 *   one (`OBS-09`);
 * - the `application/problem+json` content type written on a response: a
 *   `content-type` member inside a response call's arguments, or a header
 *   call (`.header`, `.set`, `.setHeader`, `.append`) that sets it, as a
 *   literal or a local constant, in a file that does not import
 *   `problemDetails` or `problemResponse` from the library. A content type
 *   read off a vendor's reply or sent as `accept` is not written;
 * - in a capability or domain file: `problemDetails` or `problemResponse`,
 *   a `Response`, and a handler that returns an error. A handler is the
 *   function a `handler` member holds, inline or by a name declared in the
 *   file; an error is one it built (`new NotFound(…)`, any `…Error`), one it
 *   caught, or a local or a branch of a conditional that is either.
 *
 * A surface adapter on a framework the library has no response helper for
 * builds its response around `problemDetails` and passes. The OAuth protocol
 * shape `{ error, error_description }` is not a problem body (`ERR-01`). What
 * `problemDetails` withholds is held by
 * `packages/capability/test/errors.test.ts` and
 * `error-response-strictness.test.ts`.
 *
 * Not caught: an error response with no problem shape (`CAP-11a`); a body
 * assembled by assignment or spread, under other member names, or with no
 * error status in sight; a content type built at runtime or imported; a
 * failure returned as a plain object (`{ ok: false }`); a handler imported
 * from another file, or an error returned through a helper; code under
 * `packages/`.
 */

import type { TSESLint, TSESTree } from "@typescript-eslint/utils";
import { createRule } from "../create-rule.js";
import { childrenOf, keyOf, memberOf, nameOf, objectFacts } from "../ast.js";
import { classifyFile, located } from "../layout.js";
import { matchesAny } from "../paths.js";
import { cite } from "../../cite.js";

type Options = [{ apps?: string[]; tests?: string[]; handlers?: string[]; library: string[] }];
type MessageIds = "problemBody" | "problemContentType" | "envelopeInHandler" | "responseInHandler" | "errorReturned";

const LIBRARY_BUILDERS = new Set(["problemDetails", "problemResponse"]);
const RESPONSE_METHODS = new Set(["json", "body", "send", "text", "end", "write", "html", "newResponse"]);
const RESPONSE_CLASSES = new Set(["Response", "NextResponse"]);
const HEADER_METHODS = new Set(["header", "set", "setHeader", "append"]);
const LOGGERS = /^(?:logger|log)$/i;
const LIBRARY_ERRORS = new Set([
  "DomainError", "BadRequest", "InvalidToken", "Forbidden", "NotFound", "Conflict", "Gone", "InvalidInput",
  "Locked", "RateLimited", "SpendCapReached", "InternalError", "ServiceUnavailable", "Indeterminate",
]);
const PROBLEM_TYPE = /problem\+json/i;
const CONTENT_TYPE = /^content-?type$/i;
const URI = /^(?:https?:\/\/|about:|urn:|\/)/;

type FunctionNode = TSESTree.ArrowFunctionExpression | TSESTree.FunctionExpression | TSESTree.FunctionDeclaration;
type ResponseCall = TSESTree.CallExpression | TSESTree.NewExpression;

function isFunction(node: TSESTree.Node): node is FunctionNode {
  return (
    node.type === "ArrowFunctionExpression" || node.type === "FunctionExpression" || node.type === "FunctionDeclaration"
  );
}

function isResponseCall(node: TSESTree.Node): node is ResponseCall {
  if (node.type === "NewExpression") return node.callee.type === "Identifier" && RESPONSE_CLASSES.has(node.callee.name);
  if (node.type !== "CallExpression") return false;
  const method = memberOf(node.callee);
  return method !== undefined && RESPONSE_METHODS.has(method);
}

/** `logger.internal(…)`, `deps.logger.warn(…)`, `log.info(…)`. */
function isLoggerCall(node: TSESTree.CallExpression): boolean {
  if (node.callee.type !== "MemberExpression") return false;
  if (memberOf(node.callee) === "internal") return true;
  const object = node.callee.object;
  const name = nameOf(object);
  return name !== undefined && LOGGERS.test(name);
}

function isStringify(node: TSESTree.Node): node is TSESTree.CallExpression {
  return (
    node.type === "CallExpression" &&
    node.callee.type === "MemberExpression" &&
    node.callee.object.type === "Identifier" &&
    node.callee.object.name === "JSON" &&
    memberOf(node.callee) === "stringify"
  );
}

/** The call a value is an argument of, through `JSON.stringify`. */
function argumentOf(node: TSESTree.Node): TSESTree.CallExpression | TSESTree.NewExpression | undefined {
  const parent = node.parent;
  if (parent === undefined) return undefined;
  if ((parent.type !== "CallExpression" && parent.type !== "NewExpression") || !parent.arguments.includes(node as never)) {
    return undefined;
  }
  return isStringify(parent) ? argumentOf(parent) : parent;
}

/** The response call whose arguments hold `node`, at any depth short of a function. */
function responseAround(node: TSESTree.Node): ResponseCall | undefined {
  let child = node;
  for (let at = node.parent; at !== undefined && at !== null; child = at, at = at.parent) {
    if (isFunction(at)) return undefined;
    if (isResponseCall(at) && at.arguments.includes(child as never)) return at;
  }
  return undefined;
}

function isUri(node: TSESTree.Node | undefined): boolean {
  if (node === undefined) return false;
  if (node.type === "Literal") return typeof node.value === "string" && URI.test(node.value);
  if (node.type === "TemplateLiteral") {
    return URI.test(node.quasis[0]?.value.raw ?? "") || node.quasis.some((quasi) => quasi.value.raw.includes("/"));
  }
  if (node.type === "BinaryExpression") return isUri(node.left) || isUri(node.right);
  return false;
}

const errorStatus = (node: TSESTree.Node | undefined): boolean =>
  node?.type === "Literal" && typeof node.value === "number" && node.value >= 400 && node.value < 600;

export default createRule<Options, MessageIds>({
  name: "no-hand-built-envelope",
  meta: {
    type: "problem",
    docs: {
      description:
        "An app builds no problem body and writes no problem content type by hand, and a handler throws its errors: the pipeline shapes every failure through problemDetails (library tests: packages/capability/test/errors.test.ts, error-response-strictness.test.ts).",
      enforces: ["CAP-11"],
    },
    messages: {
      problemBody:
        `A problem body is built by hand here. Throw a typed error and let the pipeline shape it, or take the body from problemDetails in a surface adapter: ${cite("CAP-11")}.`,
      problemContentType:
        `'application/problem+json' is written on a response in a file that imports no problemDetails from the library. The library shapes every error response: ${cite("CAP-11")}.`,
      envelopeInHandler:
        `'{{name}}' builds an error envelope below the surfaces. A handler throws; the pipeline writes the failure row and shapes the response: ${cite("CAP-11")}.`,
      responseInHandler:
        `A capability or domain file builds a Response. A handler returns its output or throws: ${cite("CAP-11")}.`,
      errorReturned:
        `This handler returns an error. Errors are thrown, never returned, so the pipeline audits the failure: ${cite("CAP-11")}.`,
    },
    schema: [
      {
        type: "object",
        properties: {
          apps: { type: "array", items: { type: "string" } },
          tests: { type: "array", items: { type: "string" } },
          handlers: { type: "array", items: { type: "string" } },
          library: { type: "array", items: { type: "string" } },
        },
        additionalProperties: false,
      },
    ],
  },
  defaultOptions: [
    {
      library: ["@yourfriendaaron/capability", "@yourfriendaaron/capability/**"],
    },
  ],
  create(context, [options]) {
    const here = classifyFile(context);
    if (!located(context, options.apps, here.app !== undefined) || located(context, options.tests, here.isTest)) return {};
    const below = located(context, options.handlers, here.layer === "capability" || here.layer === "domain");
    const source = context.sourceCode;

    const contentTypes: TSESTree.Node[] = [];
    const handlers = new Set<FunctionNode>();
    const reported = new Set<TSESTree.Node>();
    let takesLibraryBody = false;

    /** The declaration a name resolves to in this file. */
    const declared = (id: TSESTree.Identifier): TSESTree.Node | undefined => {
      for (let scope: TSESLint.Scope.Scope | null = source.getScope(id); scope !== null; scope = scope.upper) {
        const variable = scope.set.get(id.name);
        if (variable !== undefined) return variable.defs[0]?.node;
      }
      return undefined;
    };
    const initialiser = (node: TSESTree.Node): TSESTree.Node | undefined => {
      if (node.type !== "Identifier") return node;
      const definition = declared(node);
      return definition?.type === "VariableDeclarator" ? (definition.init ?? undefined) : definition;
    };

    const writesProblemType = (node: TSESTree.Node | undefined): boolean => {
      const value = node === undefined ? undefined : initialiser(node);
      if (value?.type === "Literal") return typeof value.value === "string" && PROBLEM_TYPE.test(value.value);
      return value?.type === "TemplateLiteral" && value.quasis.some((quasi) => PROBLEM_TYPE.test(quasi.value.raw));
    };

    /** The status a response call is given: an argument, a `status` option, or `.status(n)` before it. */
    const statuses = (call: ResponseCall): TSESTree.Node[] => {
      const out: TSESTree.Node[] = [];
      for (const argument of call.arguments.slice(1)) {
        if (argument.type === "ObjectExpression") {
          const status = objectFacts(argument).get("status")?.value;
          if (status !== undefined) out.push(status);
        } else {
          out.push(argument);
        }
      }
      for (let at: TSESTree.Node = call.callee; at.type === "MemberExpression" || at.type === "CallExpression"; ) {
        if (at.type === "CallExpression") {
          if (memberOf(at.callee) === "status" && at.arguments[0] !== undefined) out.push(at.arguments[0]);
          at = at.callee;
        } else {
          at = at.object;
        }
      }
      return out;
    };

    const problemBody = (node: TSESTree.ObjectExpression, call: TSESTree.Node | undefined): boolean => {
      const held = objectFacts(node);
      const has = (key: string): boolean => held.get(key) !== undefined;
      const status = held.get("status")?.value;
      if (status === undefined || !has("title")) return false;
      if (!["type", "detail", "code", "correlation_id"].some(has)) return false;
      if (errorStatus(status)) return true;
      if (isUri(held.get("type")?.value) && ["detail", "instance", "code"].some(has)) return true;
      if (call === undefined || !isResponseCall(call)) return false;
      if (PROBLEM_TYPE.test(source.getText(call))) return true;
      const own = source.getText(status);
      return statuses(call).some((given) => errorStatus(given) || (given.type !== "Literal" && source.getText(given) === own));
    };

    const body = (node: TSESTree.ObjectExpression, call: TSESTree.Node | undefined): void => {
      if (reported.has(node) || !problemBody(node, call)) return;
      reported.add(node);
      context.report({ node, messageId: "problemBody" });
    };

    /** Whether a returned expression is an error the handler built or caught. */
    const isError = (node: TSESTree.Node | null | undefined, caught: ReadonlySet<string>, depth = 0): boolean => {
      if (node === null || node === undefined || depth > 4) return false;
      if (node.type === "AwaitExpression" || node.type === "TSAsExpression" || node.type === "TSNonNullExpression") {
        return isError(node.type === "AwaitExpression" ? node.argument : node.expression, caught, depth + 1);
      }
      if (node.type === "ConditionalExpression") {
        return isError(node.consequent, caught, depth + 1) || isError(node.alternate, caught, depth + 1);
      }
      if (node.type === "LogicalExpression") {
        return isError(node.left, caught, depth + 1) || isError(node.right, caught, depth + 1);
      }
      if (node.type === "NewExpression") {
        return (
          node.callee.type === "Identifier" &&
          (LIBRARY_ERRORS.has(node.callee.name) || /(?:Error|Exception)$/.test(node.callee.name))
        );
      }
      if (node.type !== "Identifier") return false;
      if (caught.has(node.name)) return true;
      const definition = declared(node);
      if (definition?.type === "CatchClause") return true;
      return definition?.type === "VariableDeclarator" && isError(definition.init, caught, depth + 1);
    };

    /** Every value `fn` returns, its nested functions left out. */
    const returns = (fn: FunctionNode): { node: TSESTree.Node; caught: Set<string> }[] => {
      const out: { node: TSESTree.Node; caught: Set<string> }[] = [];
      if (fn.body.type !== "BlockStatement") return [{ node: fn.body, caught: new Set() }];
      const walk = (node: TSESTree.Node, caught: Set<string>): void => {
        if (isFunction(node)) return;
        if (node.type === "ReturnStatement" && node.argument !== null) out.push({ node: node.argument, caught });
        const inner =
          node.type === "CatchClause" && node.param?.type === "Identifier" ? new Set([...caught, node.param.name]) : caught;
        for (const child of childrenOf(node, source.visitorKeys)) walk(child, inner);
      };
      walk(fn.body, new Set());
      return out;
    };

    return {
      ImportDeclaration(node: TSESTree.ImportDeclaration) {
        if (!matchesAny(node.source.value, options.library)) return;
        for (const specifier of node.specifiers) {
          if (specifier.type !== "ImportSpecifier") takesLibraryBody = true;
          else if (specifier.imported.type === "Identifier" && LIBRARY_BUILDERS.has(specifier.imported.name)) {
            takesLibraryBody = true;
          }
        }
      },
      Identifier(node: TSESTree.Identifier) {
        if (below && LIBRARY_BUILDERS.has(node.name) && node.parent.type !== "ImportSpecifier") {
          context.report({ node, messageId: "envelopeInHandler", data: { name: node.name } });
        }
      },
      Property(node: TSESTree.Property) {
        const key = keyOf(node);
        if (key === undefined) return;
        if (key === "handler" && node.parent.type === "ObjectExpression") {
          const value = node.value.type === "Identifier" ? initialiser(node.value) : node.value;
          if (value !== undefined && isFunction(value)) handlers.add(value);
        }
        if (CONTENT_TYPE.test(key) && writesProblemType(node.value) && responseAround(node.parent) !== undefined) {
          contentTypes.push(node.value);
        }
      },
      ObjectExpression(node: TSESTree.ObjectExpression) {
        const call = argumentOf(node);
        if (call?.type === "CallExpression" && isLoggerCall(call)) return;
        body(node, call);
      },
      NewExpression(node: TSESTree.NewExpression) {
        if (below && node.callee.type === "Identifier" && node.callee.name === "Response") {
          context.report({ node, messageId: "responseInHandler" });
        }
      },
      CallExpression(node: TSESTree.CallExpression) {
        const callee = node.callee;
        if (below && callee.type === "MemberExpression" && callee.object.type === "Identifier" && callee.object.name === "Response") {
          context.report({ node, messageId: "responseInHandler" });
        }
        const method = memberOf(callee);
        const [first, second] = node.arguments;
        if (
          method !== undefined &&
          HEADER_METHODS.has(method) &&
          first?.type === "Literal" &&
          typeof first.value === "string" &&
          CONTENT_TYPE.test(first.value) &&
          writesProblemType(second)
        ) {
          contentTypes.push(second as TSESTree.Node);
        }
      },
      "CallExpression, NewExpression"(node: ResponseCall) {
        if (!isResponseCall(node)) return;
        // A body held in a local constant is read where the response takes it.
        const first = node.arguments[0];
        const given = first !== undefined && isStringify(first) ? first.arguments[0] : first;
        if (given?.type !== "Identifier") return;
        const held = initialiser(given);
        if (held?.type === "ObjectExpression") body(held, node);
      },
      "Program:exit"() {
        if (below || !takesLibraryBody) {
          for (const node of contentTypes) context.report({ node, messageId: "problemContentType" });
        }
        for (const fn of handlers) {
          for (const { node, caught } of returns(fn)) {
            if (isError(node, caught)) context.report({ node, messageId: "errorReturned" });
          }
        }
      },
    };
  },
});
