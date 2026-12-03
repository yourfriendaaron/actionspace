/**
 * `no-constructed-context-value` (`DSN-19`): a context value built in render
 * is a new object on every render, so each keystroke in the frame re-renders
 * every consumer of the context, not just the field. In an app's `ui/` and
 * the design system's `src/`, this reports the `value` of a provider
 * (`<Ctx.Provider>`, React 19's `<Ctx>` for a name ending in `Context`, or a
 * component whose name ends in `Provider`) when it is:
 *
 * - an object or array literal, a function, a `new` expression, or a
 *   conditional or logical expression yielding one;
 * - a name bound in the same component to one of those (`const`, `let` or
 *   `var`), or a function declared in the component.
 *
 * The fix is a value that keeps its identity: `useMemo` or `useCallback`
 * over its inputs, a module constant, or a store only the field subscribes
 * to (`createFieldStore`).
 *
 * Not caught: a value built by a helper the component calls, a value passed
 * through a spread of props, a provider of another name.
 */

import { ASTUtils, type TSESTree } from "@typescript-eslint/utils";
import { createRule } from "../create-rule.js";
import { UI_OPTION_PROPERTIES, type UiOptions, inUi } from "../ui-scope.js";
import { cite } from "../../cite.js";

type Options = [UiOptions];
type MessageIds = "constructedValue";

const BUILT = new Set(["ObjectExpression", "ArrayExpression", "ArrowFunctionExpression", "FunctionExpression", "NewExpression", "ClassExpression"]);

export default createRule<Options, MessageIds>({
  name: "no-constructed-context-value",
  meta: {
    type: "problem",
    docs: {
      description: "A context provider's value keeps its identity across renders: never an object, array or function built in render.",
      enforces: ["DSN-19"],
    },
    messages: {
      constructedValue:
        `The value of '{{provider}}' is built in render, so every render hands each consumer a new value and a keystroke re-renders them all. Keep its identity with useMemo or useCallback, or hold typed text in a field store (createFieldStore): ${cite("DSN-19")}.`,
    },
    schema: [{ type: "object", properties: UI_OPTION_PROPERTIES, additionalProperties: false }],
  },
  defaultOptions: [{}],
  create(context, [options]) {
    if (!inUi(context, options, [])) return {};

    /** Whether `node` yields a value built where it is written. */
    const built = (node: TSESTree.Node | null | undefined, depth = 0): boolean => {
      if (node === null || node === undefined || depth > 4) return false;
      if (BUILT.has(node.type)) return true;
      if (node.type === "ConditionalExpression") return built(node.consequent, depth + 1) || built(node.alternate, depth + 1);
      if (node.type === "LogicalExpression") return built(node.left, depth + 1) || built(node.right, depth + 1);
      if (node.type === "TSAsExpression" || node.type === "TSSatisfiesExpression" || node.type === "TSNonNullExpression") return built(node.expression, depth + 1);
      if (node.type === "Identifier") {
        const variable = ASTUtils.findVariable(context.sourceCode.getScope(node), node.name);
        const def = variable?.defs[0];
        // A binding in a function body is rebuilt each render, a function declared there among them; one at module scope is not.
        if (def === undefined || variable?.scope.type === "module" || variable?.scope.type === "global") return false;
        if (def.type === "FunctionName") return true;
        if (def.type !== "Variable") return false;
        const declarator = def.node as TSESTree.VariableDeclarator;
        // A `let` or `var` is read by its initial value, as a `const` is.
        return built(declarator.init, depth + 1);
      }
      return false;
    };

    return {
      JSXOpeningElement(node: TSESTree.JSXOpeningElement) {
        const provider = providerName(node.name);
        if (provider === undefined) return;
        for (const attribute of node.attributes) {
          if (attribute.type !== "JSXAttribute" || attribute.name.type !== "JSXIdentifier" || attribute.name.name !== "value") continue;
          const value = attribute.value;
          if (value?.type === "JSXExpressionContainer" && value.expression.type !== "JSXEmptyExpression" && built(value.expression)) {
            context.report({ node: attribute, messageId: "constructedValue", data: { provider } });
          }
        }
      },
    };
  },
});

/** The element's name when it reads as a context provider. */
function providerName(name: TSESTree.JSXTagNameExpression): string | undefined {
  if (name.type === "JSXMemberExpression") {
    const text = `${jsxText(name.object)}.${name.property.name}`;
    return name.property.name === "Provider" ? text : undefined;
  }
  if (name.type === "JSXIdentifier" && /^[A-Z]/.test(name.name) && /(?:Context|Provider)$/.test(name.name)) return name.name;
  return undefined;
}

function jsxText(name: TSESTree.JSXTagNameExpression): string {
  if (name.type === "JSXIdentifier") return name.name;
  if (name.type === "JSXMemberExpression") return `${jsxText(name.object)}.${name.property.name}`;
  return `${name.namespace.name}:${name.name.name}`;
}
