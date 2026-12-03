/**
 * `no-playwright-sleep` (`DSN-22`): a fixed sleep in a browser spec guesses
 * how long motion or a layout shift takes, so it passes on a fast machine,
 * fails on a loaded one, and hides a shift the spec exists to catch. In a
 * Playwright spec (`*.spec.*` and `test/visual/`), this reports:
 *
 * - `.waitForTimeout(…)` on any object (a page, a frame);
 * - `setTimeout` inside a `new Promise(…)` executor that resolves the
 *   promise, the hand-rolled sleep (`setTimeout(resolve, 100)`, or a callback
 *   that calls `resolve` or an alias of it, and any timer when `resolve` is no
 *   plain name); one that only rejects is a deadline, not a sleep;
 * - an import of `setTimeout` or `scheduler` (`scheduler.wait`) from
 *   `node:timers/promises`, and a namespace or
 *   default import of that module.
 *
 * The fix is to wait on the state itself: a locator assertion,
 * `expect.poll`, `motionSettled` or `expectNoLayoutShift` of
 * `@yourfriendaaron/design-system/layout`. A spec that passes real time on
 * purpose (a soak, a timer under test against the real stack) carries a
 * disable whose reason says so.
 *
 * Not caught: a sleep in a helper module the spec imports, a timer kept under
 * another name, a timer callback that resolves through a helper it calls.
 */

import type { TSESTree } from "@typescript-eslint/utils";
import { nameOf } from "../ast.js";
import { createRule } from "../create-rule.js";
import { matchesFile } from "../layout.js";
import { executorAround, importsSleep, PLAYWRIGHT_SPECS, timerResolves, TIMER_MODULES } from "../sleep.js";
import { cite } from "../../cite.js";

type Options = [{ specs?: string[] }];
type MessageIds = "sleep";

export default createRule<Options, MessageIds>({
  name: "no-playwright-sleep",
  meta: {
    type: "problem",
    docs: {
      description: "A Playwright spec waits on a state, never a fixed sleep.",
      enforces: ["DSN-22"],
    },
    messages: {
      sleep:
        `'{{call}}' sleeps a fixed time, which guesses how long motion or a shift takes and hides the shift. Wait on the state: a locator assertion, expect.poll, motionSettled or expectNoLayoutShift: ${cite("DSN-22")}.`,
    },
    schema: [{ type: "object", properties: { specs: { type: "array", items: { type: "string" } } }, additionalProperties: false }],
  },
  defaultOptions: [{}],
  create(context, [options]) {
    if (!matchesFile(context, options.specs ?? PLAYWRIGHT_SPECS)) return {};
    const source = context.sourceCode;

    return {
      CallExpression(node: TSESTree.CallExpression) {
        const name = nameOf(node.callee);
        if (name === "waitForTimeout" && node.callee.type === "MemberExpression") {
          context.report({ node, messageId: "sleep", data: { call: source.getText(node.callee) } });
        } else if (name === "setTimeout") {
          const executor = executorAround(source.getAncestors(node));
          if (executor !== undefined && timerResolves(node, executor, source.visitorKeys)) {
            context.report({ node, messageId: "sleep", data: { call: "new Promise(… setTimeout …)" } });
          }
        }
      },
      ImportDeclaration(node: TSESTree.ImportDeclaration) {
        if (!TIMER_MODULES.has(String(node.source.value))) return;
        for (const specifier of node.specifiers) {
          if (importsSleep(specifier)) context.report({ node: specifier, messageId: "sleep", data: { call: "setTimeout from timers/promises" } });
        }
      },
    };
  },
});
