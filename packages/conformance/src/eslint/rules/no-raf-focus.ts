/**
 * `no-raf-focus` (`DSN-24`): focus moved on a frame or a timer races the
 * commit that renders its target, so on a slow device it lands on nothing or
 * on the element the target replaces, and a screen reader announces the
 * wrong place. In an app's `ui/` and the design system's `src/`, this
 * reports `.focus()` called, at any depth of nested functions, inside the
 * callback of `requestAnimationFrame`, `setTimeout`, `queueMicrotask` or a
 * `.then` (bare or on `window` or `globalThis`).
 *
 * The fix is `useFocusOnceRendered`, which moves focus after the commit that
 * renders its target. The focus module (`src/focus.ts`) is the sanctioned
 * path and is exempt.
 *
 * Not caught: focus moved through a helper the callback calls, `focus`
 * passed as the callback itself (`setTimeout(el.focus)`), a timer kept under
 * another name.
 */

import type { TSESTree } from "@typescript-eslint/utils";
import { nameOf } from "../ast.js";
import { createRule } from "../create-rule.js";
import { UI_OPTION_PROPERTIES, type UiOptions, inUi } from "../ui-scope.js";
import { cite } from "../../cite.js";

type Options = [UiOptions];
type MessageIds = "deferredFocus";

const SANCTIONED = ["**/design-system/src/focus.ts", "**/design-system/src/focus.tsx"];
const DEFERRERS = new Set(["requestAnimationFrame", "setTimeout", "queueMicrotask", "then"]);

export default createRule<Options, MessageIds>({
  name: "no-raf-focus",
  meta: {
    type: "problem",
    docs: {
      description: "Browser code moves focus after the commit that renders its target, never on a frame or a timer.",
      enforces: ["DSN-24"],
    },
    messages: {
      deferredFocus:
        `focus() inside '{{deferrer}}' races the commit that renders its target. Move focus with useFocusOnceRendered, which waits for that commit: ${cite("DSN-24")}.`,
    },
    schema: [{ type: "object", properties: UI_OPTION_PROPERTIES, additionalProperties: false }],
  },
  defaultOptions: [{}],
  create(context, [options]) {
    if (!inUi(context, options, SANCTIONED)) return {};

    /** The deferring call whose callback holds `node`, innermost first. */
    const deferrer = (node: TSESTree.Node): string | undefined => {
      const chain = context.sourceCode.getAncestors(node);
      for (let i = chain.length - 1; i > 0; i -= 1) {
        const fn = chain[i] as TSESTree.Node;
        const parent = chain[i - 1] as TSESTree.Node;
        if (fn.type !== "ArrowFunctionExpression" && fn.type !== "FunctionExpression") continue;
        if (parent.type !== "CallExpression" || !parent.arguments.includes(fn as TSESTree.CallExpressionArgument)) continue;
        const name = nameOf(parent.callee);
        if (name !== undefined && DEFERRERS.has(name)) return name;
      }
      return undefined;
    };

    return {
      CallExpression(node: TSESTree.CallExpression) {
        if (node.callee.type !== "MemberExpression" || nameOf(node.callee) !== "focus") return;
        const name = deferrer(node);
        if (name !== undefined) context.report({ node, messageId: "deferredFocus", data: { deferrer: name } });
      },
    };
  },
});
