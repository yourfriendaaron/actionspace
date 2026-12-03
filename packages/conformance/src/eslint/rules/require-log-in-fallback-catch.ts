/**
 * `require-log-in-fallback-catch` (`OBS-06`, `ERR-11`): `catch { return fallback; }`
 * passes `no-empty-catch` yet erases the failure's only trace.
 *
 * Logging means calling `<x>.internal(…)`, a method on a `loggers` name,
 * passing such a name to a call (the callee is handed the logger), or calling
 * one of the app's `refusals`: a helper it names because the helper logs the
 * refusal it renders.
 *
 * An expected answer needs no line: a catch that binds no error, around a
 * try that calls a `decoders` entry (`JSON.parse`, `decodeURIComponent`,
 * `new URL`…) and awaits nothing, whose every statement returns a sentinel
 * (a value built by no call). Any other expected fallback takes a justified
 * disable.
 *
 * Not caught: promise `.catch(() => x)`, a log after the `return` or in a dead
 * branch, a helper that logs without being handed the logger, a `refusals`
 * helper that does not in fact log, an operational failure thrown by a
 * synchronous call beside the decode. The rule runs only on `paths` (the
 * five layer globs by default), so a swallowing catch in `src/domain/**` or
 * `src/db/**` is outside it, and `no-empty-catch` holds an empty one only.
 */

import type { TSESTree } from "@typescript-eslint/utils";
import { createRule } from "../create-rule.js";
import { childrenOf, memberOf, nameOf } from "../ast.js";
import { matchesFile } from "../layout.js";
import { cite } from "../../cite.js";

type Options = [{ paths: string[]; loggers: string[]; refusals: string[]; decoders: string[] }];
type MessageIds = "fallbackWithoutLog";

const FUNCTION_TYPES = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
]);

export default createRule<Options, MessageIds>({
  name: "require-log-in-fallback-catch",
  meta: {
    type: "problem",
    docs: {
      description: "A catch that returns a fallback logs a catalogued event first.",
      enforces: ["OBS-06", "ERR-11"],
    },
    messages: {
      fallbackWithoutLog:
        `This catch returns a fallback and leaves no line: log a catalogued event before returning, or call a refusal helper the rule's refusals option names. An expected answer to a decode or parse binds no error and returns a sentinel; any other takes a disable with a comment saying so: ${cite("OBS-06")}.`,
    },
    schema: [
      {
        type: "object",
        properties: {
          paths: { type: "array", items: { type: "string" } },
          loggers: { type: "array", items: { type: "string" } },
          refusals: { type: "array", items: { type: "string" } },
          decoders: { type: "array", items: { type: "string" } },
        },
        additionalProperties: false,
      },
    ],
  },
  defaultOptions: [
    {
      paths: ["**/surfaces/**", "**/protocol/**", "**/identity/**", "**/connectors/**", "**/jobs/**"],
      loggers: ["logger", "log"],
      refusals: [],
      decoders: ["JSON.parse", "decodeURIComponent", "decodeURI", "atob", "URL", "BigInt", "structuredClone"],
    },
  ],
  create(context, [options]) {
    if (!matchesFile(context, options.paths)) return {};
    const loggers = new Set(options.loggers.map((name) => name.toLowerCase()));
    const isLogger = (node: TSESTree.Node): boolean => {
      const name = nameOf(node);
      return name !== undefined && loggers.has(name.toLowerCase());
    };

    const refusals = new Set(options.refusals);
    const decoders = new Set(options.decoders);

    const isLoggingCall = (node: TSESTree.CallExpression): boolean => {
      const callee = node.callee;
      const name = nameOf(callee);
      if (name !== undefined && refusals.has(name)) return true;
      if (callee.type === "MemberExpression") {
        if (memberOf(callee) === "internal") return true;
        if (isLogger(callee.object)) return true;
      }
      return node.arguments.some((arg) => isLogger(arg));
    };

    /** `JSON.parse` in `JSON.parse(x)`, `decodeURIComponent` in `decodeURIComponent(x)`, `URL` in `new URL(x)`. */
    const decoderName = (node: TSESTree.CallExpression | TSESTree.NewExpression): string | undefined => {
      const callee = node.callee;
      if (callee.type === "Identifier") return callee.name;
      const property = memberOf(callee);
      const object = callee.type === "MemberExpression" ? nameOf(callee.object) : undefined;
      return property === undefined ? undefined : object === undefined ? property : `${object}.${property}`;
    };

    const children = (node: TSESTree.Node): TSESTree.Node[] => childrenOf(node, context.sourceCode.visitorKeys);

    /** What a try block does, skipping nested functions: whether it decodes, and whether it awaits. */
    const tryFacts = (root: TSESTree.Node): { decodes: boolean; awaits: boolean } => {
      const found = { decodes: false, awaits: false };
      const visit = (node: TSESTree.Node): void => {
        if (FUNCTION_TYPES.has(node.type)) return;
        if (node.type === "AwaitExpression" || node.type === "YieldExpression") found.awaits = true;
        if (node.type === "ForOfStatement" && node.await) found.awaits = true;
        if (node.type === "CallExpression" || node.type === "NewExpression") {
          const name = decoderName(node);
          if (name !== undefined && decoders.has(name)) found.decodes = true;
        }
        children(node).forEach(visit);
      };
      visit(root);
      return found;
    };

    /** A value built by no call: a literal, a name, or an object or array of them. */
    const isSentinel = (node: TSESTree.Node | null): boolean => {
      if (node === null) return true;
      if (FUNCTION_TYPES.has(node.type)) return false;
      if (["CallExpression", "NewExpression", "AwaitExpression", "YieldExpression", "TaggedTemplateExpression"].includes(node.type)) {
        return false;
      }
      return children(node).every(isSentinel);
    };

    /** `catch { return sentinel; }` around a decode that awaits nothing: an expected answer, not a failure. */
    const isExpectedDecodeAnswer = (node: TSESTree.CatchClause): boolean => {
      if (node.param !== null) return false;
      const attempt = node.parent;
      if (attempt.type !== "TryStatement") return false;
      const facts = tryFacts(attempt.block);
      if (!facts.decodes || facts.awaits) return false;
      return (
        node.body.body.length > 0 &&
        node.body.body.every((statement) => statement.type === "ReturnStatement" && isSentinel(statement.argument))
      );
    };

    /** Nested functions are skipped: they run later or never. */
    const scan = (root: TSESTree.Node) => {
      const found = { returns: false, throws: false, logs: false };
      const visit = (node: TSESTree.Node): void => {
        if (FUNCTION_TYPES.has(node.type)) return;
        if (node.type === "ReturnStatement") found.returns = true;
        if (node.type === "ThrowStatement") found.throws = true;
        if (node.type === "CallExpression" && isLoggingCall(node)) found.logs = true;
        children(node).forEach(visit);
      };
      visit(root);
      return found;
    };

    return {
      CatchClause(node: TSESTree.CatchClause) {
        const found = scan(node.body);
        if (found.returns && !found.throws && !found.logs && !isExpectedDecodeAnswer(node)) {
          context.report({ node, messageId: "fallbackWithoutLog" });
        }
      },
    };
  },
});
