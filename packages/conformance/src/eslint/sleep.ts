/**
 * What a fixed sleep looks like, read once for every rule that refuses one
 * (`no-playwright-sleep`, `no-fixed-wait-in-test`):
 *
 * - a `setTimeout` inside a `new Promise(…)` executor that resolves the
 *   promise (`setTimeout(resolve, 100)`, or a callback that calls `resolve`
 *   or an alias of it; any timer when `resolve` is no plain name). One that
 *   only rejects is a deadline, not a sleep;
 * - `setTimeout` and `scheduler` (`scheduler.wait`) of `node:timers/promises`.
 *
 * A delay that is absent or a literal `0` is a yield to the event loop, not a
 * sleep: a rule that cares reads it through `isZeroDelay`.
 */

import type { TSESTree } from "@typescript-eslint/utils";
import { childrenOf, nameOf } from "./ast.js";

/** The Playwright specs `no-playwright-sleep` reads by default; `no-fixed-wait-in-test` leaves their sleeps to it. */
export const PLAYWRIGHT_SPECS: readonly string[] = ["**/*.spec.ts", "**/*.spec.tsx", "**/*.spec.mts", "**/*.spec.js", "**/*.spec.mjs", "**/test/visual/**"];

export const TIMER_MODULES: ReadonlySet<string> = new Set(["node:timers/promises", "timers/promises"]);
/** What `timers/promises` sleeps with: `setTimeout`, and `scheduler`, whose `wait` is the same sleep. */
export const SLEEPERS: ReadonlySet<string> = new Set(["setTimeout", "scheduler"]);

export type Executor = TSESTree.ArrowFunctionExpression | TSESTree.FunctionExpression;
type VisitorKeys = { readonly [type: string]: readonly string[] | undefined };

/** The executor of `new Promise(executor)` when `node` is one; `undefined` otherwise. */
export function promiseExecutor(node: TSESTree.Node | undefined): Executor | undefined {
  if (node?.type !== "NewExpression" || nameOf(node.callee) !== "Promise") return undefined;
  const fn = node.arguments[0];
  return fn?.type === "ArrowFunctionExpression" || fn?.type === "FunctionExpression" ? fn : undefined;
}

/** The innermost `new Promise(…)` executor `ancestors` (outermost first, as `getAncestors` gives them) holds. */
export function executorAround(ancestors: readonly TSESTree.Node[]): Executor | undefined {
  for (let i = ancestors.length - 1; i > 0; i -= 1) {
    const fn = ancestors[i] as TSESTree.Node;
    if (promiseExecutor(ancestors[i - 1]) === fn) return fn as Executor;
  }
  return undefined;
}

/** Whether `node` names one of `aliases` anywhere: a call of it, or it handed on. */
function names(node: TSESTree.Node, aliases: ReadonlySet<string>, keys: VisitorKeys): boolean {
  return (node.type === "Identifier" && aliases.has(node.name)) || childrenOf(node, keys).some((child) => names(child, aliases, keys));
}

/** The executor's `resolve` and every name declared in it whose initialiser names one (`const done = resolve`). */
function aliasesOf(executor: Executor, resolve: string, keys: VisitorKeys): Set<string> {
  const aliases = new Set([resolve]);
  const declarators: TSESTree.VariableDeclarator[] = [];
  const collect = (node: TSESTree.Node): void => {
    if (node.type === "VariableDeclarator") declarators.push(node);
    for (const child of childrenOf(node, keys)) collect(child);
  };
  collect(executor.body);
  for (let grown = true; grown; ) {
    grown = false;
    for (const declarator of declarators) {
      if (declarator.id.type !== "Identifier" || aliases.has(declarator.id.name) || declarator.init === null) continue;
      if (names(declarator.init, aliases, keys)) {
        aliases.add(declarator.id.name);
        grown = true;
      }
    }
  }
  return aliases;
}

/** The timer resolves the executor's promise: its callback is `resolve` or an alias of it, or names one; a `resolve` the rule cannot name counts. */
export function timerResolves(timer: TSESTree.CallExpression, executor: Executor, keys: VisitorKeys): boolean {
  const first = executor.params[0];
  if (first === undefined) return false;
  if (first.type !== "Identifier") return true;
  const callback = timer.arguments[0];
  return callback !== undefined && names(callback, aliasesOf(executor, first.name, keys), keys);
}

/** The `setTimeout` calls inside `executor` that resolve its promise, the timers of nested executors left to those. */
export function resolvingTimers(executor: Executor, keys: VisitorKeys): TSESTree.CallExpression[] {
  const out: TSESTree.CallExpression[] = [];
  const visit = (node: TSESTree.Node): void => {
    if (node !== executor && promiseExecutor(node) !== undefined) return;
    if (node.type === "CallExpression" && nameOf(node.callee) === "setTimeout" && timerResolves(node, executor, keys)) out.push(node);
    for (const child of childrenOf(node, keys)) visit(child);
  };
  visit(executor.body);
  return out;
}

/** A delay that does not wait: absent, or the literal `0`. */
export function isZeroDelay(node: TSESTree.Node | undefined): boolean {
  return node === undefined || (node.type === "Literal" && node.value === 0);
}

/** Whether an import specifier of a timer module brings a sleep in: `setTimeout`, `scheduler`, or the whole module. */
export function importsSleep(specifier: TSESTree.ImportClause): boolean {
  return (
    specifier.type === "ImportNamespaceSpecifier" ||
    specifier.type === "ImportDefaultSpecifier" ||
    (specifier.type === "ImportSpecifier" && specifier.imported.type === "Identifier" && SLEEPERS.has(specifier.imported.name))
  );
}
