/**
 * `no-raw-problem-detail` (`DSN-15`): a problem's `detail` is written for the
 * developer reading the log, so shown to a person it reads as system
 * mechanics, and a code that has a person's sentence never needs it. In an
 * app's `ui/` and the design system's `src/`, this reports reading `detail`
 * from an object whose name reads as a refusal (`problem`, `error`, `err`,
 * `refusal`, `failure`, `rejection`, or a name ending in one):
 *
 * - `problem.detail`, `query.error.detail`, `refusal["detail"]`;
 * - `const { detail } = problem`.
 *
 * The fix is the screen state for the code (`ScreenState`, whose error-code
 * sentences the design system holds), which renders the person's sentence
 * and offers re-read on a version conflict. The states and error-code
 * modules (`src/states.tsx`, `src/error-codes.ts`) are the sanctioned path
 * and are exempt.
 *
 * Not caught: a problem held under a name that does not read as one
 * (`body.detail`), `detail` passed on through a spread, a problem read in a
 * helper outside the scope.
 */

import type { TSESTree } from "@typescript-eslint/utils";
import { keyOf, nameOf, withoutTypeWrappers } from "../ast.js";
import { createRule } from "../create-rule.js";
import { UI_OPTION_PROPERTIES, type UiOptions, inUi } from "../ui-scope.js";
import { cite } from "../../cite.js";

type Options = [UiOptions];
type MessageIds = "rawDetail";

const SANCTIONED = ["**/design-system/src/states.tsx", "**/design-system/src/error-codes.ts"];
const REFUSAL_NAME = /(?:problem|error|err|refusal|failure|rejection)$/i;

export default createRule<Options, MessageIds>({
  name: "no-raw-problem-detail",
  meta: {
    type: "problem",
    docs: {
      description: "Browser code never shows a problem's raw detail: each error code renders its sentence for the person.",
      enforces: ["DSN-15"],
    },
    messages: {
      rawDetail:
        `'{{name}}.detail' is the problem's text for a developer, not a sentence for the person. Render the screen state for its code (ScreenState), which shows the code's sentence and offers re-read on a version conflict: ${cite("DSN-15")}.`,
    },
    schema: [{ type: "object", properties: UI_OPTION_PROPERTIES, additionalProperties: false }],
  },
  defaultOptions: [{}],
  create(context, [options]) {
    if (!inUi(context, options, SANCTIONED)) return {};

    /** The object's last name when it reads as a refusal. */
    const refusal = (node: TSESTree.Node | null | undefined): string | undefined => {
      const name = nameOf(withoutTypeWrappers(node));
      return name !== undefined && REFUSAL_NAME.test(name) ? name : undefined;
    };

    return {
      MemberExpression(node: TSESTree.MemberExpression) {
        if (nameOf(node) !== "detail") return;
        const name = refusal(node.object);
        if (name !== undefined) context.report({ node, messageId: "rawDetail", data: { name } });
      },
      VariableDeclarator(node: TSESTree.VariableDeclarator) {
        if (node.id.type !== "ObjectPattern") return;
        const name = refusal(node.init);
        if (name === undefined) return;
        const property = node.id.properties.find((entry) => entry.type === "Property" && keyOf(entry) === "detail");
        if (property !== undefined) context.report({ node: property, messageId: "rawDetail", data: { name } });
      },
    };
  },
});
