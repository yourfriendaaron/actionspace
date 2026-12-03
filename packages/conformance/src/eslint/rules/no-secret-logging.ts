/**
 * `no-secret-logging`: logs carry identifiers, never contents (`SEC-05`); a
 * logged bearer token outlives its lifetime (`JWT-05`) for the whole retention.
 *
 * A member expression is named by its last property, so `ctx.token.jti`
 * passes; a method call reads its receiver with it (`token.slice(0, 8)`), and
 * a function handed to a logging call is walked to its body
 * (`rows.map(r => r.token)`). Not caught: renamed secrets, values the logger
 * fetches itself, variable computed keys. A redacting logger gets a justified
 * disable.
 */

import type { TSESTree } from "@typescript-eslint/utils";
import { createRule } from "../create-rule.js";
import { nameOf } from "../ast.js";
import { cite } from "../../cite.js";

type Options = [{ loggers: string[]; secrets: string[] }];
type MessageIds = "secretLogged";

const DEFAULT_LOGGERS = ["console", "logger", "log", "pino", "winston"];
const DEFAULT_SECRETS = [
  "token", "accesstoken", "refreshtoken", "idtoken", "jwt", "bearer",
  "secret", "clientsecret", "password", "passphrase", "apikey", "credential",
  "credentials", "authorization", "auth", "header", "headers", "cookie",
  "cookies", "body", "payload", "req", "request", "res", "response",
  "privatekey", "signingkey",
];

const normalize = (name: string): string => name.toLowerCase().replace(/[_-]/g, "");

export default createRule<Options, MessageIds>({
  name: "no-secret-logging",
  meta: {
    type: "problem",
    docs: {
      description: "No token, header, body, or credential passed to a logging call.",
      enforces: ["SEC-05", "JWT-08"],
    },
    messages: {
      secretLogged:
        `'{{name}}' must not reach a log. Log the subject, the token id, or the correlation id instead: ${cite("SEC-05")}.`,
    },
    schema: [
      {
        type: "object",
        properties: {
          loggers: { type: "array", items: { type: "string" } },
          secrets: { type: "array", items: { type: "string" } },
        },
        additionalProperties: false,
      },
    ],
  },
  defaultOptions: [{ loggers: DEFAULT_LOGGERS, secrets: DEFAULT_SECRETS }],
  create(context, [options]) {
    const secrets = new Set(options.secrets.map(normalize));
    const loggers = new Set(options.loggers.map((name) => name.toLowerCase()));

    /** A logger, named by its identifier or its last property (`ctx.logger`). */
    const isLogger = (node: TSESTree.Node): boolean =>
      (node.type === "Identifier" && loggers.has(node.name.toLowerCase())) ||
      (node.type === "MemberExpression" &&
        node.property.type === "Identifier" &&
        loggers.has(node.property.name.toLowerCase()));

    const isLoggingCall = (node: TSESTree.CallExpression): boolean => {
      const callee = node.callee;
      if (callee.type === "Identifier") return loggers.has(callee.name.toLowerCase());
      if (callee.type !== "MemberExpression") return false;
      if (isLogger(callee.object)) return true;
      // A logger built at the call site: `logger.child({ … }).info(…)`,
      // `getLogger().warn(…)`.
      if (callee.object.type === "CallExpression") {
        const maker = callee.object.callee;
        if (maker.type === "Identifier") {
          const name = maker.name.toLowerCase();
          return loggers.has(name) || name.endsWith("logger");
        }
        return (
          maker.type === "MemberExpression" &&
          maker.property.type === "Identifier" &&
          (maker.property.name === "child" || maker.property.name === "with") &&
          isLogger(maker.object)
        );
      }
      return false;
    };

    /** True when reported, so a subtree is not reported twice. */
    const check = (node: TSESTree.Node): boolean => {
      const name = nameOf(node);
      if (name !== undefined && secrets.has(normalize(name))) {
        context.report({ node, messageId: "secretLogged", data: { name } });
        return true;
      }
      return false;
    };

    /** Member expressions are leaves, so `ctx.token.jti` (`AUD-06a`) is not read as `token`. */
    const walk = (node: TSESTree.Node | null | undefined): void => {
      if (node == null) return;
      switch (node.type) {
        case "Identifier":
        case "MemberExpression":
          check(node);
          return;
        case "ObjectExpression":
          for (const property of node.properties) {
            if (property.type === "SpreadElement") {
              walk(property.argument);
              continue;
            }
            const key =
              property.key.type === "Identifier" ? property.key.name
              : property.key.type === "Literal" && typeof property.key.value === "string"
                ? property.key.value
                : undefined;
            if (key !== undefined && secrets.has(normalize(key))) {
              context.report({ node: property, messageId: "secretLogged", data: { name: key } });
              continue;
            }
            walk(property.value);
          }
          return;
        case "TemplateLiteral":
          for (const expression of node.expressions) walk(expression);
          return;
        case "TaggedTemplateExpression":
          walk(node.quasi);
          return;
        case "BinaryExpression":
          walk(node.left);
          walk(node.right);
          return;
        case "LogicalExpression":
          walk(node.left);
          walk(node.right);
          return;
        case "ConditionalExpression":
          walk(node.consequent);
          walk(node.alternate);
          return;
        case "ArrayExpression":
          for (const element of node.elements) walk(element);
          return;
        case "CallExpression":
          // The callee is a leaf too, so a helper called `token()` is read; a
          // method call reads its receiver (`headers.get(…)`).
          if (node.callee.type === "MemberExpression") walk(node.callee.object);
          if (!check(node.callee)) for (const argument of node.arguments) walk(argument);
          return;
        case "ArrowFunctionExpression":
        case "FunctionExpression":
          // A function handed in is run by the callee; its body's values are logged.
          walk(node.body);
          return;
        case "BlockStatement":
          for (const statement of node.body) walk(statement);
          return;
        case "ReturnStatement":
          walk(node.argument);
          return;
        case "AwaitExpression":
        case "SpreadElement":
        case "UnaryExpression":
          walk(node.argument);
          return;
        case "TSAsExpression":
        case "TSNonNullExpression":
        case "TSSatisfiesExpression":
          walk(node.expression);
          return;
        default:
          return;
      }
    };

    return {
      CallExpression(node: TSESTree.CallExpression) {
        if (!isLoggingCall(node)) return;
        for (const argument of node.arguments) walk(argument);
      },
    };
  },
});
