/**
 * `no-invoker-in-capability` (`CAP-02`): a handler reaches another capability
 * through `ctx.invoke` alone. The app's exported invoker, called from a
 * handler, lets the handler name the surface the call arrived through and
 * skips what `ctx.invoke` holds: the invoker the callee reads (`CAP-28`), the
 * key it inherits (`CAP-23`), `invokes_destructive` (`CAP-08`) and the `mcp`
 * bound (`CAP-25`).
 *
 * Catches, in a capability file: a value import or a re-export of
 * `createInvoker` or of a name in `invokers` (a default import too, under the
 * local name it is given), and `createInvoker` or a listed name read off a
 * namespace import.
 *
 * Not caught: an invoker exported under a name `invokers` does not list (add
 * it to the options), a default import under a neutral local name, one
 * handed to the handler in an argument or held on an object, and a
 * runtime-built module name.
 */

import type { TSESLint, TSESTree } from "@typescript-eslint/utils";
import { createRule } from "../create-rule.js";
import { memberOf } from "../ast.js";
import { classifyFile, located } from "../layout.js";
import { cite } from "../../cite.js";

type Options = [{ capabilities?: string[]; invokers: string[] }];
type MessageIds = "invokerInCapability";

const FACTORY = "createInvoker";

const nameOf = (node: TSESTree.Identifier | TSESTree.StringLiteral): string =>
  node.type === "Identifier" ? node.name : node.value;

export default createRule<Options, MessageIds>({
  name: "no-invoker-in-capability",
  meta: {
    type: "problem",
    docs: {
      description: "A capability file never imports the app's invoker or createInvoker; a handler invokes through ctx.invoke.",
      enforces: ["CAP-02", "CAP-28"],
    },
    messages: {
      invokerInCapability:
        `A capability file must not hold '{{name}}'. A handler reaches another capability through ctx.invoke, which runs the complete pipeline with the surface the call arrived through and the calling capability as its invoker: ${cite("CAP-02")}.`,
    },
    schema: [
      {
        type: "object",
        properties: {
          capabilities: { type: "array", items: { type: "string" } },
          invokers: { type: "array", items: { type: "string" } },
        },
        additionalProperties: false,
      },
    ],
  },
  defaultOptions: [{ invokers: ["invoke", "invoker"] }],
  create(context, [options]) {
    if (!located(context, options.capabilities, classifyFile(context).layer === "capability")) return {};
    const denied = new Set([FACTORY, ...options.invokers]);
    const report = (node: TSESTree.Node, name: string): void => {
      context.report({ node, messageId: "invokerInCapability", data: { name } });
    };
    /** A namespace import: a member read off it is the module's own export. */
    const namespaceImport = (id: TSESTree.Identifier): boolean => {
      for (
        let scope: TSESLint.Scope.Scope | null = context.sourceCode.getScope(id);
        scope !== null;
        scope = scope.upper
      ) {
        const variable = scope.set.get(id.name);
        if (variable === undefined) continue;
        return variable.defs.length === 1 && variable.defs[0]?.type === "ImportBinding" && variable.defs[0].node.type === "ImportNamespaceSpecifier";
      }
      return false;
    };

    return {
      ImportDeclaration(node: TSESTree.ImportDeclaration) {
        if (node.importKind === "type") return;
        for (const specifier of node.specifiers) {
          if (specifier.type === "ImportSpecifier" && specifier.importKind === "type") continue;
          if (specifier.type === "ImportDefaultSpecifier") {
            if (denied.has(specifier.local.name)) report(specifier, specifier.local.name);
            continue;
          }
          if (specifier.type !== "ImportSpecifier") continue;
          const name = nameOf(specifier.imported);
          if (denied.has(name)) report(specifier, name);
        }
      },
      ExportNamedDeclaration(node: TSESTree.ExportNamedDeclaration) {
        if (node.source === null || node.exportKind === "type") return;
        for (const specifier of node.specifiers) {
          const name = nameOf(specifier.local);
          if (denied.has(name)) report(specifier, name);
        }
      },
      MemberExpression(node: TSESTree.MemberExpression) {
        const name = memberOf(node);
        if (name === FACTORY) report(node, name);
        // `runtime.invoke(…)`: a listed name read off a namespace import.
        else if (
          name !== undefined &&
          denied.has(name) &&
          node.object.type === "Identifier" &&
          namespaceImport(node.object)
        ) {
          report(node, name);
        }
      },
    };
  },
});
