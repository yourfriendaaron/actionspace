/**
 * `no-logic-in-surface`: a surface translates, it does not decide (`CAP-02`).
 * A filter in a surface is a business rule on one transport only (`CAP-03`).
 *
 * Not caught: values more than one assignment or a helper away, values fetched
 * another way (`no-surface-db-access`), and `.find`/`&&`/indexing, which are
 * ordinary transport work too often to report.
 */

import type { TSESTree } from "@typescript-eslint/utils";
import { createRule } from "../create-rule.js";
import { childrenOf } from "../ast.js";
import { importVisitor } from "../imports.js";
import { classifyFile, classifyPath, located } from "../layout.js";
import { importTarget } from "../paths.js";
import { cite } from "../../cite.js";

type Options = [{ surfaces?: string[]; domain?: string[]; invoke: string[] }];
type MessageIds = "domainImport" | "domainConditional";

export default createRule<Options, MessageIds>({
  name: "no-logic-in-surface",
  meta: {
    type: "problem",
    docs: {
      description:
        "A surface adapter imports no domain module and branches on no capability result.",
      enforces: ["CAP-02"],
    },
    messages: {
      domainImport:
        `A surface must not import the domain ('{{source}}'). It calls invoke(capability, input, ctx) and renders the outcome: ${cite("CAP-02")}.`,
      domainConditional:
        `A surface must not branch on a capability's result. A filter here is a business rule that exists on one transport only: ${cite("CAP-02")} and ${cite("CAP-03")}.`,
    },
    schema: [
      {
        type: "object",
        properties: {
          surfaces: { type: "array", items: { type: "string" } },
          domain: { type: "array", items: { type: "string" } },
          invoke: { type: "array", items: { type: "string" } },
        },
        additionalProperties: false,
      },
    ],
  },
  defaultOptions: [
    {
      invoke: ["invoke"],
    },
  ],
  create(context, [options]) {
    if (!located(context, options.surfaces, classifyFile(context).layer === "surface")) return {};

    /** Variables, not names, so a same-named parameter elsewhere is not confused. */
    const fromInvoke = new Set<unknown>();

    const isInvoke = (node: TSESTree.Node | null | undefined): boolean => {
      if (node == null) return false;
      const call =
        node.type === "AwaitExpression" ? node.argument
        : node;
      if (call.type !== "CallExpression") return false;
      const callee = call.callee;
      const name =
        callee.type === "Identifier" ? callee.name
        : callee.type === "MemberExpression" && callee.property.type === "Identifier"
          ? callee.property.name
          : undefined;
      return name !== undefined && options.invoke.includes(name);
    };

    const variableOf = (node: TSESTree.Identifier): unknown => {
      let scope: ReturnType<typeof context.sourceCode.getScope> | null =
        context.sourceCode.getScope(node);
      while (scope !== null) {
        const found = scope.variables.find((variable) => variable.name === node.name);
        if (found !== undefined) return found;
        scope = scope.upper;
      }
      return undefined;
    };

    const rootIdentifier = (node: TSESTree.Node): TSESTree.Identifier | undefined => {
      let current: TSESTree.Node = node;
      while (current.type === "MemberExpression") current = current.object;
      return current.type === "Identifier" ? current : undefined;
    };

    const readsInvokeResult = (node: TSESTree.Node): boolean => {
      let found = false;
      const consider = (identifier: TSESTree.Identifier | undefined): void => {
        if (identifier === undefined) return;
        const variable = variableOf(identifier);
        if (variable !== undefined && fromInvoke.has(variable)) found = true;
      };
      const walk = (current: TSESTree.Node | null | undefined): void => {
        if (found || current == null || typeof current.type !== "string") return;
        if (current.type === "Identifier") {
          consider(current);
          return;
        }
        if (current.type === "MemberExpression") {
          consider(rootIdentifier(current));
          if (found) return;
        }
        childrenOf(current, context.sourceCode.visitorKeys).forEach(walk);
      };
      walk(node);
      return found;
    };

    const checkTest = (node: TSESTree.Node, test: TSESTree.Node | null): void => {
      if (test == null) return;
      if (!readsInvokeResult(test)) return;
      context.report({ node, messageId: "domainConditional" });
    };

    return {
      ...importVisitor(({ source, node }) => {
        const target = importTarget(context.filename, source);
        if (!located(context, options.domain, classifyPath(context, target).layer === "domain", target)) return;
        context.report({ node, messageId: "domainImport", data: { source } });
      }),
      VariableDeclarator(node: TSESTree.VariableDeclarator) {
        if (!isInvoke(node.init)) return;
        for (const variable of context.sourceCode.getDeclaredVariables(node)) {
          fromInvoke.add(variable);
        }
      },
      CallExpression(node: TSESTree.CallExpression) {
        // The receiver must come from `invoke`, not the predicate: filtering a
        // transport-local list by `out.id` is nobody's business rule.
        const callee = node.callee;
        if (callee.type !== "MemberExpression") return;
        if (callee.property.type !== "Identifier" || callee.property.name !== "filter") return;
        if (!readsInvokeResult(callee.object)) return;
        context.report({ node, messageId: "domainConditional" });
      },
      IfStatement(node: TSESTree.IfStatement) {
        checkTest(node, node.test);
      },
      ConditionalExpression(node: TSESTree.ConditionalExpression) {
        checkTest(node, node.test);
      },
      SwitchStatement(node: TSESTree.SwitchStatement) {
        checkTest(node, node.discriminant);
      },
    };
  },
});
