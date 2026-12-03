/**
 * `no-raw-security-header` (`SEC-17a`): a security or CORS header written in
 * an app is a second posture beside `securityHeaders` and
 * `corsResponseHeaders`, and the snapshot over those two never sees it. In an
 * app, outside tests, this reports the name of such a header wherever it is
 * written as a literal, in any letter case (an object key, an argument to
 * `set` or `append`, a host configuration's header list, a whole header line
 * such as `"X-Frame-Options: DENY"`), a value import of a header or CORS
 * middleware (`middleware`), and a call that turns one on (`enableCors(…)`).
 *
 * The header names are the ones the module sets, their report-only and
 * cross-origin siblings, every `Access-Control-*` response header and
 * `Timing-Allow-Origin`. `X-Robots-Tag` is `require-noindex`'s (`SEC-16`).
 * Removing one from a response the app relays (`headers.delete(name)`) sets
 * no posture and is not reported.
 *
 * Not caught: a name built at run time (`"Content-" + kind`) or read from
 * data; a middleware not on the list; a header set in a host's own
 * configuration file that is not code; a policy passed to the module that is
 * looser than the app needs.
 */

import type { TSESTree } from "@typescript-eslint/utils";
import { isAppCode, namesPackage } from "../app-code.js";
import { nameOf, textOf } from "../ast.js";
import { createRule } from "../create-rule.js";
import { importVisitor } from "../imports.js";
import { cite } from "../../cite.js";

type Options = [{ headers: string[]; middleware: string[] }];
type MessageIds = "rawHeader" | "headerMiddleware";

const HEADERS = [
  "content-security-policy", "content-security-policy-report-only", "strict-transport-security",
  "x-content-type-options", "referrer-policy", "x-frame-options", "permissions-policy", "feature-policy",
  "cross-origin-opener-policy", "cross-origin-embedder-policy", "cross-origin-resource-policy",
  "x-xss-protection", "x-permitted-cross-domain-policies", "access-control-allow-origin",
  "access-control-allow-credentials", "access-control-allow-methods", "access-control-allow-headers",
  "access-control-expose-headers", "access-control-max-age", "access-control-allow-private-network",
  "timing-allow-origin",
];
const MIDDLEWARE = [
  "helmet", "cors", "hono/cors", "hono/secure-headers", "@fastify/helmet", "@fastify/cors", "@koa/cors",
  "koa-helmet", "@elysiajs/cors", "elysia-helmet", "next-secure-headers", "nextjs-cors", "h3-cors",
  "@hapi/cors-headers", "micro-cors", "lusca",
];

const REMOVERS = new Set(["delete", "remove", "removeHeader"]);
const ENABLERS = new Set(["enableCors"]);

export default createRule<Options, MessageIds>({
  name: "no-raw-security-header",
  meta: {
    type: "problem",
    docs: {
      description: "App code writes no security or CORS header name and imports no header or CORS middleware.",
      enforces: ["SEC-17a"],
    },
    messages: {
      rawHeader:
        `'{{name}}' is written by hand. Security headers come from securityHeaders and CORS from corsResponseHeaders in @yourfriendaaron/capability, where one snapshot holds the posture: ${cite("SEC-17a")}.`,
      headerMiddleware:
        `'{{source}}' sets security or CORS headers beside the one module. Apply securityHeaders and corsResponseHeaders from @yourfriendaaron/capability: ${cite("SEC-17a")}.`,
    },
    schema: [
      {
        type: "object",
        properties: {
          headers: { type: "array", items: { type: "string" } },
          middleware: { type: "array", items: { type: "string" } },
        },
        additionalProperties: false,
      },
    ],
  },
  defaultOptions: [{ headers: HEADERS, middleware: MIDDLEWARE }],
  create(context, [options]) {
    if (!isAppCode(context)) return {};
    const headers = new Set(options.headers.map((name) => name.toLowerCase()));
    const removal = (node: TSESTree.Node): boolean => {
      const call = node.parent;
      return call?.type === "CallExpression" && call.arguments[0] === node && REMOVERS.has(nameOf(call.callee) ?? "");
    };
    const named = (node: TSESTree.Literal | TSESTree.TemplateLiteral): void => {
      // A template's leading text holds the name of a header written as one line.
      const lead = node.type === "TemplateLiteral" ? node.quasis[0]?.value.cooked : undefined;
      const written = textOf(node) ?? lead ?? undefined;
      const name = written?.split(":")[0]?.trim();
      if (name === undefined || !headers.has(name.toLowerCase()) || removal(node)) return;
      if (textOf(node) === undefined && !written?.includes(":")) return;
      context.report({ node, messageId: "rawHeader", data: { name } });
    };

    const visitor = importVisitor(({ source, node, typeOnly }) => {
      if (!typeOnly && namesPackage(options.middleware, source)) {
        context.report({ node, messageId: "headerMiddleware", data: { source } });
      }
    }) as { CallExpression: (node: TSESTree.CallExpression) => void } & Record<string, (node: never) => void>;

    return {
      ...visitor,
      CallExpression(node: TSESTree.CallExpression) {
        visitor.CallExpression(node);
        const name = nameOf(node.callee);
        if (name !== undefined && ENABLERS.has(name)) context.report({ node, messageId: "headerMiddleware", data: { source: name } });
      },
      Literal: named,
      TemplateLiteral: named,
    };
  },
});
