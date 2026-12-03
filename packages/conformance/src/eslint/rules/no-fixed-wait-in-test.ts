/**
 * `no-fixed-wait-in-test` (`WF-35`, `WF-36`): a test that sleeps a fixed
 * time guesses how long a state takes to arrive, and a loaded runner
 * outlasts the guess; a test that binds a fixed port collides with the next
 * worktree or tier that runs the same test. Both pass on an idle machine and
 * go red under load, never because the product broke. In a test file
 * (`tests`, default the runner's files and the helpers beside them), this
 * reports:
 *
 * - `sleep`: an `await` of a fixed sleep in the test's own control flow: a
 *   `new Promise(…)` that resolves through `setTimeout` with a delay,
 *   `setTimeout(n)` or `scheduler.wait(n)` of `node:timers/promises`, or a
 *   call of a helper in the file that returns one (`sleep(100)`,
 *   `delay(50)`);
 * - `poll`: a `for`, `while` or `do` loop whose body awaits such a sleep, a
 *   poll that counts its tries against the clock;
 * - `port`: a non-zero port literal, written in place or bound to a `const`,
 *   handed to `.listen(…)` (`server.listen(3000)`, `{ port: 3000 }`) or to a
 *   `serve(…)` options object.
 *
 * The fix waits on the state itself (`vi.waitFor`, `expect.poll`, the event
 * the code emits), drives time with fake timers (`vi.advanceTimersByTimeAsync`)
 * or an injected clock, and binds port 0 and reads the port it got.
 *
 * A vitest `globalSetup` module (one that exports `setup`, `teardown` or a
 * default function and runs no test, suite or hook) runs outside any test,
 * where `vi.waitFor` and `expect.poll` throw: its sleeps and polls are not
 * reported, and its ports still are.
 *
 * Never reported: a fake-timer call, `vi.waitFor`, `expect.poll`; a
 * zero-delay yield (`setTimeout(resolve)`, `setTimeout(resolve, 0)`, a
 * helper called with `0` or with its default of `0`); a `setTimeout` sleep in
 * a file that calls `useFakeTimers` with `setTimeout` faked, which the test
 * advances by hand (`timers/promises` is never faked, so its sleeps still
 * count); a sleep in a stand-in: a function handed to the code under test
 * rather than run by the test (an object literal's method or property, a
 * class member, an argument to `vi.fn`, `mockImplementation` or any call
 * other than a test, a hook or an array or promise callback, and a named
 * function the file hands on as a value), where the delay is the fake's
 * behaviour and no assertion times it. A case whose subject is real time (a
 * deadline that must pass, a blocked call given its chance before the test
 * asserts it still waits, a soak) says so with a `// real time: <why>`
 * comment on the line above the sleep's statement or the loop that holds it.
 * The marker sits by the sleep, never over a function or a file: a reason
 * written for a clock read (a poll's give-up deadline) is no reason for the
 * poll's sleeps. Sleeps in a Playwright spec are left to
 * `no-playwright-sleep`, which holds them.
 *
 * Not caught: a sleep under a name the file imports, a helper reached through
 * another helper's return more than three deep, a stand-in called directly
 * by the test that is also handed on, a fake timer one case installs and
 * another case's real sleep, a port built at run time or read from an
 * environment variable, and a port handed to any other API.
 */

import type { TSESTree } from "@typescript-eslint/utils";
import { keyOf, memberOf, nameOf, withoutTypeWrappers } from "../ast.js";
import { createRule } from "../create-rule.js";
import { literalValue, TEST_FILES } from "../expectation.js";
import { matchesFile } from "../layout.js";
import { importsSleep, isZeroDelay, PLAYWRIGHT_SPECS, promiseExecutor, resolvingTimers, TIMER_MODULES } from "../sleep.js";
import { cite } from "../../cite.js";

type Options = [{ tests?: string[] }];
type MessageIds = "sleep" | "poll" | "port";
type Fn = TSESTree.FunctionDeclaration | TSESTree.FunctionExpression | TSESTree.ArrowFunctionExpression;

/** A sleep through the global `setTimeout`, which fake timers replace, or through `timers/promises`, which they never do. */
type SleepKind = "timer" | "promises";

const LOOPS = new Set(["ForStatement", "ForInStatement", "ForOfStatement", "WhileStatement", "DoWhileStatement"]);
const FUNCTIONS = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);
/** The calls whose function argument is the test itself: a case, a suite, a hook. */
const TEST_CALLS = new Set(["it", "test", "describe", "suite", "bench", "beforeAll", "beforeEach", "afterAll", "afterEach"]);
/** The calls that run their function argument now, as part of the code around them. */
const RUN_NOW = new Set(["map", "flatMap", "forEach", "filter", "some", "every", "find", "findIndex", "reduce", "then", "catch", "finally", "from", "act"]);
const REAL_TIME = /^\s*real time:\s*\S/;
const STATEMENT = /(?:Statement|Declaration)$/;
const HELPER_DEPTH = 3;

/** `it` in `it(…)`, `it.each(table)(…)`, `test.concurrent.skip(…)`. */
function rootName(callee: TSESTree.Node): string | undefined {
  let current: TSESTree.Node = callee;
  for (;;) {
    if (current.type === "MemberExpression") current = current.object;
    else if (current.type === "CallExpression") current = current.callee;
    else if (current.type === "TaggedTemplateExpression") current = current.tag;
    else break;
  }
  return current.type === "Identifier" ? current.name : undefined;
}

/** What a helper returns: an arrow's expression body, or a block's last `return`. */
function returned(fn: Fn): TSESTree.Node | undefined {
  if (fn.body.type !== "BlockStatement") return fn.body;
  const last = fn.body.body.at(-1);
  return last?.type === "ReturnStatement" ? (last.argument ?? undefined) : undefined;
}

/** A `useFakeTimers` call fakes `setTimeout`: no literal `toFake` list, or one naming it, and no literal `toNotFake` naming it. */
function fakesSetTimeout(call: TSESTree.CallExpression): boolean {
  if (memberOf(call.callee) !== "useFakeTimers") return false;
  const options = call.arguments[0];
  const list = (key: string): unknown[] | undefined => {
    if (options?.type !== "ObjectExpression") return undefined;
    const property = options.properties.find((p): p is TSESTree.Property => p.type === "Property" && keyOf(p) === key);
    if (property?.value.type !== "ArrayExpression") return undefined;
    return property.value.elements.map((element) => (element?.type === "Literal" ? element.value : undefined));
  };
  const toFake = list("toFake");
  return (toFake === undefined || toFake.includes("setTimeout")) && !(list("toNotFake") ?? []).includes("setTimeout");
}

export default createRule<Options, MessageIds>({
  name: "no-fixed-wait-in-test",
  meta: {
    type: "problem",
    docs: {
      description: "A test waits on a state and binds port 0, never a fixed sleep, a counted poll or a fixed port.",
      enforces: ["WF-35", "WF-36"],
    },
    messages: {
      sleep:
        `'{{call}}' sleeps a fixed time in a test, which guesses how long the state takes, and a loaded machine outlasts the guess. Wait on the state: vi.waitFor, expect.poll or the event the code emits; drive time with fake timers. A case whose subject is real time says so on the line above the sleep, or above its loop: \`// real time: <why>\`: ${cite("WF-35")}.`,
      poll:
        `This loop sleeps between tries, so it counts its tries against the clock and a loaded machine runs out of them. Wait with vi.waitFor or expect.poll, which retry on the state until their timeout, or on the event the code emits. A case whose subject is real time says so on the line above the sleep, or above its loop: \`// real time: <why>\`: ${cite("WF-35")}.`,
      port:
        `Port {{port}} is fixed, so a second run of this test (another worktree, another tier) finds it taken. Listen on port 0 and read the port it bound from address(): ${cite("WF-36")}.`,
    },
    schema: [{ type: "object", properties: { tests: { type: "array", items: { type: "string" } } }, additionalProperties: false }],
  },
  defaultOptions: [{}],
  create(context, [options]) {
    if (!matchesFile(context, options.tests ?? TEST_FILES)) return {};
    const source = context.sourceCode;
    const sleepsHere = !matchesFile(context, PLAYWRIGHT_SPECS);

    const zero = (node: TSESTree.Node | undefined): boolean => {
      if (isZeroDelay(node)) return true;
      const value = literalValue(context, node)?.value;
      return value?.type === "Literal" && value.value === 0;
    };

    const fixedPort = (node: TSESTree.Node | undefined): number | undefined => {
      const value = literalValue(context, node)?.value;
      return value?.type === "Literal" && typeof value.value === "number" && value.value !== 0 ? value.value : undefined;
    };
    const reportPort = (node: TSESTree.Node | undefined): void => {
      const port = fixedPort(node);
      if (node !== undefined && port !== undefined) context.report({ node, messageId: "port", data: { port: String(port) } });
    };
    const portOption = (node: TSESTree.Node | undefined): TSESTree.Node | undefined => {
      const object = withoutTypeWrappers(node);
      if (object?.type !== "ObjectExpression") return undefined;
      const property = object.properties.find((p): p is TSESTree.Property => p.type === "Property" && keyOf(p) === "port");
      return property?.value;
    };

    // What the file holds, read at its end: helpers and stand-ins may be declared after the case that uses them.
    const awaits: TSESTree.AwaitExpression[] = [];
    const helpers = new Map<string, Fn>();
    const promiseSetTimeouts = new Set<string>();
    const schedulers = new Set<string>();
    const timerModules = new Set<string>();
    let fakeTimers = false;
    /** vitest's globalSetup shape: `setup`, `teardown` or a default function exported, and no test, suite or hook run. */
    let exportsSetup = false;
    let runsTests = false;
    const SETUP_NAMES = new Set(["setup", "teardown"]);

    /** The kind of sleep `node` is, when it is a fixed one. */
    const sleepOf = (node: TSESTree.Node | undefined, depth = 0): SleepKind | undefined => {
      const expression = withoutTypeWrappers(node);
      if (expression === undefined) return undefined;
      const executor = promiseExecutor(expression);
      if (executor !== undefined) {
        return resolvingTimers(executor, source.visitorKeys).some((timer) => !zero(timer.arguments[1])) ? "timer" : undefined;
      }
      if (expression.type !== "CallExpression") return undefined;
      const { callee } = expression;
      const [first] = expression.arguments;
      if (callee.type === "Identifier" && promiseSetTimeouts.has(callee.name)) return zero(first) ? undefined : "promises";
      if (callee.type === "MemberExpression") {
        const method = memberOf(callee);
        const object = callee.object;
        const module = (n: TSESTree.Node): boolean => n.type === "Identifier" && timerModules.has(n.name);
        const scheduler =
          method === "wait" &&
          ((object.type === "Identifier" && schedulers.has(object.name)) || (memberOf(object) === "scheduler" && object.type === "MemberExpression" && module(object.object)));
        if (scheduler || (method === "setTimeout" && module(object))) return zero(first) ? undefined : "promises";
        return undefined;
      }
      if (callee.type !== "Identifier" || depth >= HELPER_DEPTH) return undefined;
      const helper = helpers.get(callee.name);
      if (helper === undefined) return undefined;
      const kind = sleepOf(returned(helper), depth + 1);
      if (kind === undefined) return undefined;
      const param = helper.params[0];
      const delayZero = first === undefined ? param?.type === "AssignmentPattern" && zero(param.right) : first.type !== "SpreadElement" && zero(first);
      return delayZero ? undefined : kind;
    };

    /** Whether a named function is only ever called, so it runs in the test's flow; one handed on as a value is a stand-in. */
    const onlyCalled = (fn: Fn): boolean => {
      const declarator = fn.parent.type === "VariableDeclarator" && fn.parent.init === fn ? fn.parent : undefined;
      const name = fn.type === "FunctionDeclaration" ? fn.id?.name : declarator?.id.type === "Identifier" ? declarator.id.name : undefined;
      if (name === undefined) return false;
      const variable = source.getDeclaredVariables(declarator ?? fn).find((v) => v.name === name);
      if (variable === undefined) return false;
      return variable.references.every(
        (reference) => reference.init === true || (reference.identifier.parent.type === "CallExpression" && reference.identifier.parent.callee === reference.identifier),
      );
    };

    /** Whether the function `fn` runs as part of what holds it: a case or hook, a run-now callback, a call in place, or a helper only ever called. */
    const runsInFlow = (fn: Fn): "test" | "inline" | "helper" | undefined => {
      const parent = fn.parent;
      if (parent.type === "CallExpression" && parent.callee === fn) return "inline";
      if (promiseExecutor(parent) === fn) return "inline";
      if (parent.type === "CallExpression" && parent.arguments.includes(fn as TSESTree.CallExpressionArgument)) {
        if (TEST_CALLS.has(rootName(parent.callee) ?? "")) return "test";
        if (RUN_NOW.has(nameOf(parent.callee) ?? "")) return "inline";
        return undefined;
      }
      if (fn.type === "FunctionDeclaration" || (parent.type === "VariableDeclarator" && parent.init === fn)) return onlyCalled(fn) ? "helper" : undefined;
      return undefined;
    };

    /** Whether an await belongs to the test's own control flow rather than a stand-in. */
    const inFlow = (node: TSESTree.Node): boolean => {
      for (let current: TSESTree.Node | undefined = node.parent; current !== undefined; current = current.parent ?? undefined) {
        if (!FUNCTIONS.has(current.type)) continue;
        const how = runsInFlow(current as Fn);
        if (how === undefined) return false;
        if (how !== "inline") return true;
      }
      return true;
    };

    /** The innermost loop around `node` inside the function it runs in, through the functions that function runs in place (`act(async () => …)`). */
    const loopAround = (node: TSESTree.Node): TSESTree.Node | undefined => {
      for (let current: TSESTree.Node | undefined = node.parent; current !== undefined; current = current.parent ?? undefined) {
        if (FUNCTIONS.has(current.type) && runsInFlow(current as Fn) !== "inline") return undefined;
        if (LOOPS.has(current.type)) return current;
      }
      return undefined;
    };

    /** A `// real time:` reason sits on the line above the sleep's statement, or above a statement holding it in the same function or one it runs in place (the loop that polls). */
    const marked = (node: TSESTree.Node): boolean => {
      for (let current: TSESTree.Node | undefined = node.parent; current !== undefined && !(FUNCTIONS.has(current.type) && runsInFlow(current as Fn) !== "inline"); current = current.parent ?? undefined) {
        if (STATEMENT.test(current.type) && source.getCommentsBefore(current).some((comment) => REAL_TIME.test(comment.value))) return true;
      }
      return false;
    };

    const collectFunction =(name: string | undefined, fn: TSESTree.Node | null | undefined): void => {
      if (name !== undefined && fn !== null && fn !== undefined && FUNCTIONS.has(fn.type)) helpers.set(name, fn as Fn);
    };

    return {
      ImportDeclaration(node) {
        if (!TIMER_MODULES.has(String(node.source.value))) return;
        for (const specifier of node.specifiers) {
          if (!importsSleep(specifier)) continue;
          if (specifier.type !== "ImportSpecifier") timerModules.add(specifier.local.name);
          else if (specifier.imported.type === "Identifier" && specifier.imported.name === "scheduler") schedulers.add(specifier.local.name);
          else promiseSetTimeouts.add(specifier.local.name);
        }
      },
      FunctionDeclaration(node) {
        collectFunction(node.id?.name, node);
      },
      VariableDeclarator(node) {
        if (node.id.type === "Identifier") collectFunction(node.id.name, node.init);
      },
      AwaitExpression(node) {
        awaits.push(node);
      },
      ExportNamedDeclaration(node) {
        const declaration = node.declaration;
        if (declaration?.type === "FunctionDeclaration" && SETUP_NAMES.has(declaration.id?.name ?? "")) exportsSetup = true;
        if (declaration?.type === "VariableDeclaration") {
          for (const declarator of declaration.declarations) if (declarator.id.type === "Identifier" && SETUP_NAMES.has(declarator.id.name)) exportsSetup = true;
        }
        for (const specifier of node.specifiers) if (specifier.exported.type === "Identifier" && SETUP_NAMES.has(specifier.exported.name)) exportsSetup = true;
      },
      ExportDefaultDeclaration(node) {
        if (FUNCTIONS.has(node.declaration.type)) exportsSetup = true;
      },
      CallExpression(node) {
        if (TEST_CALLS.has(rootName(node.callee) ?? "")) runsTests = true;
        if (fakesSetTimeout(node)) fakeTimers = true;
        if (memberOf(node.callee) === "listen" && node.callee.type === "MemberExpression") {
          const [first] = node.arguments;
          if (fixedPort(first) !== undefined) reportPort(first);
          for (const argument of node.arguments) reportPort(portOption(argument));
        } else if (nameOf(node.callee) === "serve") {
          for (const argument of node.arguments) reportPort(portOption(argument));
        }
      },
      "Program:exit"() {
        if (!sleepsHere || (exportsSetup && !runsTests)) return;
        const loops = new Set<TSESTree.Node>();
        for (const node of awaits) {
          const kind = sleepOf(node.argument);
          if (kind === undefined || (kind === "timer" && fakeTimers) || !inFlow(node) || marked(node)) continue;
          const loop = loopAround(node);
          if (loop !== undefined) {
            if (!loops.has(loop)) context.report({ node: loop, messageId: "poll" });
            loops.add(loop);
          } else {
            context.report({ node, messageId: "sleep", data: { call: source.getText(node.argument).split("\n")[0] ?? "" } });
          }
        }
      },
    };
  },
});
