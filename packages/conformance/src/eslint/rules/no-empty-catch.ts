/**
 * `no-empty-catch` (`ERR-11`): an empty or log-only catch, or one whose every
 * statement only names or voids the error, returns as though the call
 * succeeded, and no failure audit row is written (`CAP-11`).
 *
 * Not caught: a helper that rethrows, a logger name not in `loggers`.
 */

import type { TSESTree } from "@typescript-eslint/utils";
import { createRule } from "../create-rule.js";
import { cite } from "../../cite.js";

type Options = [{ loggers: string[] }];
type MessageIds = "emptyCatch" | "logOnlyCatch";

export default createRule<Options, MessageIds>({
  name: "no-empty-catch",
  meta: {
    type: "problem",
    docs: {
      description: "A catch block handles the error or rethrows it.",
      enforces: ["ERR-11"],
    },
    messages: {
      emptyCatch:
        `This catch swallows the error. Handle it or rethrow: ${cite("ERR-11")}.`,
      logOnlyCatch:
        `This catch only logs and continues, which returns as though the call succeeded: ${cite("ERR-11")}.`,
    },
    schema: [
      {
        type: "object",
        properties: { loggers: { type: "array", items: { type: "string" } } },
        additionalProperties: false,
      },
    ],
  },
  defaultOptions: [{ loggers: ["console", "logger", "log", "pino", "winston"] }],
  create(context, [options]) {
    const loggers = new Set(options.loggers.map((name) => name.toLowerCase()));

    const isLoggingStatement = (statement: TSESTree.Statement): boolean => {
      if (statement.type !== "ExpressionStatement") return false;
      let expression = statement.expression;
      if (expression.type === "AwaitExpression") expression = expression.argument;
      if (expression.type !== "CallExpression") return false;
      const callee = expression.callee;
      if (callee.type === "Identifier") return loggers.has(callee.name.toLowerCase());
      if (callee.type !== "MemberExpression") return false;
      const object = callee.object;
      if (object.type === "Identifier") return loggers.has(object.name.toLowerCase());
      return (
        object.type === "MemberExpression" &&
        object.property.type === "Identifier" &&
        loggers.has(object.property.name.toLowerCase())
      );
    };

    /** `void error` and a bare `error` silence the unused binding, nothing more. */
    const discardsError = (statement: TSESTree.Statement): boolean => {
      if (statement.type !== "ExpressionStatement") return false;
      const expression = statement.expression;
      if (expression.type === "Identifier") return true;
      return (
        expression.type === "UnaryExpression" &&
        expression.operator === "void" &&
        expression.argument.type === "Identifier"
      );
    };

    return {
      CatchClause(node: TSESTree.CatchClause) {
        const body = node.body.body;
        if (body.length === 0) {
          context.report({ node, messageId: "emptyCatch" });
          return;
        }
        if (body.every(isLoggingStatement)) {
          context.report({ node, messageId: "logOnlyCatch" });
          return;
        }
        if (body.every(discardsError)) {
          context.report({ node, messageId: "emptyCatch" });
        }
      },
    };
  },
});
