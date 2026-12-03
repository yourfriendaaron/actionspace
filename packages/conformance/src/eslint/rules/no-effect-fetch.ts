/**
 * `no-effect-fetch` (`DSN-20`): a read started in an effect has no deadline
 * and is never aborted when superseded, so a slow answer lands over a newer
 * one and a stalled one holds the screen. In an app's `ui/` and the design
 * system's `src/`, this reports a call inside the callback of `useEffect`,
 * `useLayoutEffect` or `useInsertionEffect` (bare or on a namespace such as
 * `React.`), at any depth of nested functions, to:
 *
 * - `fetch`, bare or on `globalThis`, `window` or `self`;
 * - `fetchWithDeadline`;
 * - `new XMLHttpRequest()`.
 *
 * The fix is the read path (`DSN-18`): a query through the live client, which
 * joins a default timeout to the caller's signal, or `pollWhenVisible` for a
 * poll. The live client (`src/live/**`) and the poll (`src/poll.ts`) are the
 * sanctioned paths and are exempt.
 *
 * Not caught: a read through an imported helper the effect calls, an HTTP
 * client library, `fetch` kept under another name, an effect hook wrapped in
 * a custom hook of another name.
 */

import type { TSESTree } from "@typescript-eslint/utils";
import { nameOf } from "../ast.js";
import { createRule } from "../create-rule.js";
import { READ_PATHS, UI_OPTION_PROPERTIES, type UiOptions, inUi } from "../ui-scope.js";
import { cite } from "../../cite.js";

type Options = [UiOptions];
type MessageIds = "effectFetch";

const EFFECTS = new Set(["useEffect", "useLayoutEffect", "useInsertionEffect"]);
const GLOBALS = new Set(["globalThis", "window", "self"]);

export default createRule<Options, MessageIds>({
  name: "no-effect-fetch",
  meta: {
    type: "problem",
    docs: {
      description: "No effect fetches in browser code: a read goes through the live client or pollWhenVisible.",
      enforces: ["DSN-20"],
    },
    messages: {
      effectFetch:
        `'{{call}}' runs in an effect, so it has no deadline and is never aborted when a newer read supersedes it. Read through the live client's query (or pollWhenVisible for a poll), which joins a default timeout to the caller's signal: ${cite("DSN-20")}.`,
    },
    schema: [{ type: "object", properties: UI_OPTION_PROPERTIES, additionalProperties: false }],
  },
  defaultOptions: [{}],
  create(context, [options]) {
    if (!inUi(context, options, READ_PATHS)) return {};

    const inEffect = (node: TSESTree.Node): boolean =>
      context.sourceCode.getAncestors(node).some(
        (ancestor, index, chain) =>
          (ancestor.type === "ArrowFunctionExpression" || ancestor.type === "FunctionExpression") &&
          isEffectCallback(ancestor, chain[index - 1]),
      );

    const report = (node: TSESTree.Node, call: string): void => {
      if (inEffect(node)) context.report({ node, messageId: "effectFetch", data: { call } });
    };

    return {
      CallExpression(node: TSESTree.CallExpression) {
        const callee = node.callee;
        if (callee.type === "Identifier" && (callee.name === "fetch" || callee.name === "fetchWithDeadline")) {
          report(node, callee.name);
        } else if (
          callee.type === "MemberExpression" &&
          nameOf(callee) === "fetch" &&
          callee.object.type === "Identifier" &&
          GLOBALS.has(callee.object.name)
        ) {
          report(node, context.sourceCode.getText(callee));
        }
      },
      NewExpression(node: TSESTree.NewExpression) {
        if (nameOf(node.callee) === "XMLHttpRequest") report(node, "new XMLHttpRequest");
      },
    };
  },
});

/** `fn` is the first argument of an effect hook's call. */
function isEffectCallback(fn: TSESTree.Node, parent: TSESTree.Node | undefined): boolean {
  return parent?.type === "CallExpression" && parent.arguments[0] === fn && EFFECTS.has(nameOf(parent.callee) ?? "");
}
