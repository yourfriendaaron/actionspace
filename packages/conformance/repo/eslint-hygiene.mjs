// The repository's own lint rules over its test trees (eslint.config.js),
// written the way the conformance pack's are ("A rule only your app needs ...
// lives in your repository", contracts/guides/enforcement.md). Each refuses a
// shape that failed a tier on a loaded machine and was not a product defect;
// packages/conformance/test/repo/eslint-hygiene.test.ts holds each to a
// failing and a passing case.
//
// - `listen-zero-then-close`: a function that calls `.listen(0 ...)` on a
//   server, reads its `.address()` and closes it hands out a port that
//   another process may bind before its user does (EADDRINUSE). Keep the
//   server listening and use it, or start the user on port 0 and read
//   the port it bound, retrying on EADDRINUSE. Not reported: a close
//   in a `finally` block or in a function handed on to run later (a teardown
//   list), which close a server its user has had all along.
//
// - `no-real-clock`: a test that reads the machine's clock (`Date.now()`,
//   `new Date()` or `Date()` with no argument, `performance.now()`) derives
//   a value from the hour it runs and the load it runs under, and a value a
//   pinned clock or a bound compares it with drifts (a daily rotation read
//   against a pinned date went red every morning). Pin the clock: the file
//   calls `vi.useFakeTimers` (a `toFake` list that omits `Date` or
//   `performance` leaves that one real) or `vi.setSystemTime`, or the test
//   hands the code an injected clock it sets (a `now` port returning a fixed
//   Date). A case whose subject is wall time (a deadline that cuts a stall
//   off, a poll's give-up, a benchmark, a soak) says so with a
//   `// real time: <why>` comment, which covers the function it sits in, or
//   the whole file at its top level. The test files that predate the rule
//   are listed with their count in packages/conformance/repo/real-clock-grandfathered.txt,
//   which eslint.config.js hands the rule as `grandfathered`: a listed file
//   may hold that many unmarked reads and no more, and one that holds fewer
//   is reported until its count is lowered to match.
//
// A fixed sleep or poll in a test is the pack's `no-fixed-wait-in-test`.
//
// Known gaps: a probe split across functions, a clock read in a helper module
// outside the test trees, a fake timer one case installs and another case's
// real read.

import { readFileSync } from "node:fs";
import { relative, sep } from "node:path";

const FUNCTIONS = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);

const zero = (node) => node?.type === "Literal" && node.value === 0;

const listenZeroThenClose = {
  meta: {
    type: "problem",
    docs: { description: "No port is read from a closed listen(0) probe." },
    messages: {
      probe: "A port read from a listen(0) server that is then closed is taken again before its user binds it (EADDRINUSE). Keep the server listening and use it, or start the user on port 0 and read the port it bound, retrying on EADDRINUSE. (WF-36)",
    },
    schema: [],
  },
  create(context) {
    const source = context.sourceCode;
    const member = (node) => (node.callee.type === "MemberExpression" && node.callee.property.type === "Identifier" ? node.callee.property.name : undefined);
    /** Whether a function is run now, as part of the code around it: a `new Promise(...)` executor, or a callback handed to the server's own `listen`, `address` or `close`. A function handed elsewhere (a teardown list's `push`, `afterAll`) runs later, after the port's user is done. */
    const runNow = (parent) =>
      (parent?.type === "NewExpression" && parent.callee.type === "Identifier" && parent.callee.name === "Promise") ||
      (parent?.type === "CallExpression" && ["listen", "address", "close"].includes(member(parent) ?? ""));
    /** The calls of `method` on `object` in `fn`'s body, through functions run now, outside a `finally` block (teardown, once the port's user is done). */
    const calls = (fn, object, method) => {
      let found = false;
      const visit = (node, parent) => {
        if (found || node === null || typeof node !== "object") return;
        if (node !== fn && FUNCTIONS.has(node.type) && !runNow(parent)) return;
        if (parent?.type === "TryStatement" && parent.finalizer === node) return;
        if (node.type === "CallExpression" && member(node) === method && source.getText(node.callee.object) === object) found = true;
        for (const key of source.visitorKeys[node.type] ?? []) {
          const child = node[key];
          if (Array.isArray(child)) child.forEach((c) => visit(c, node));
          else visit(child, node);
        }
      };
      visit(fn, undefined);
      return found;
    };
    return {
      CallExpression(node) {
        if (member(node) !== "listen") return;
        const [first] = node.arguments;
        const port0 = zero(first) || (first?.type === "ObjectExpression" && first.properties.some((p) => p.type === "Property" && p.key.type === "Identifier" && p.key.name === "port" && zero(p.value)));
        if (!port0) return;
        const object = source.getText(node.callee.object);
        // The function the probe lives in: a function run now (a Promise executor, listen's own callback) belongs to it.
        const chain = source.getAncestors(node);
        let fn;
        for (let i = chain.length - 1; i >= 0 && fn === undefined; i -= 1) {
          if (chain[i].type === "Program" || (FUNCTIONS.has(chain[i].type) && !runNow(chain[i - 1]))) fn = chain[i];
        }
        if (fn !== undefined && calls(fn, object, "address") && calls(fn, object, "close")) context.report({ node, messageId: "probe" });
      },
    };
  },
};

const REAL_TIME = /^\s*real time:\s*\S/;
const CLOCKS = ["Date", "performance"];

/** The clock a node reads, `Date` or `performance`, when it reads the machine's own. */
function realRead(node) {
  if (node.type === "NewExpression") return node.callee.type === "Identifier" && node.callee.name === "Date" && node.arguments.length === 0 ? "Date" : undefined;
  if (node.type !== "CallExpression") return undefined;
  const { callee } = node;
  if (callee.type === "Identifier" && callee.name === "Date") return "Date";
  if (callee.type !== "MemberExpression" || callee.computed || callee.property.type !== "Identifier" || callee.property.name !== "now") return undefined;
  return callee.object.type === "Identifier" && CLOCKS.includes(callee.object.name) ? callee.object.name : undefined;
}

/** The clocks a fake-timer call pins: `setSystemTime` pins `Date`; `useFakeTimers` every clock, or the ones a literal `toFake` names, less a literal `toNotFake`. */
function pinned(node) {
  const callee = node.callee;
  const name = callee.type === "MemberExpression" && !callee.computed && callee.property.type === "Identifier" ? callee.property.name : undefined;
  if (name === "setSystemTime") return ["Date"];
  if (name !== "useFakeTimers") return [];
  const options = node.arguments[0];
  const list = (key) => {
    const property = options?.type === "ObjectExpression" ? options.properties.find((p) => p.type === "Property" && p.key.type === "Identifier" && p.key.name === key) : undefined;
    if (property?.value.type !== "ArrayExpression") return undefined;
    return property.value.elements.filter((e) => e?.type === "Literal").map((e) => e.value);
  };
  const toFake = list("toFake");
  const toNotFake = list("toNotFake") ?? [];
  return CLOCKS.filter((clock) => (toFake === undefined || toFake.includes(clock)) && !toNotFake.includes(clock));
}

const noRealClock = {
  meta: {
    type: "problem",
    docs: { description: "A test pins the clock it reads, or says why it reads wall time." },
    messages: {
      read: "'{{read}}' reads the machine's clock in a test, so what it derives moves with the hour and the load the test runs under. Pin it: vi.useFakeTimers or vi.setSystemTime, or an injected clock the test sets (a `now` port returning a fixed Date). A case whose subject is wall time (a deadline that cuts a stall off, a poll's give-up, a benchmark) says so in its function: `// real time: <why>`. (WF-35){{grandfathered}}",
      stale: "{{file}} holds {{holds}} unmarked clock reads and packages/conformance/repo/real-clock-grandfathered.txt allows it {{allowed}}: lower its count to {{holds}}, or remove its line when that is 0.",
    },
    schema: [{ type: "object", properties: { grandfathered: { type: "object", additionalProperties: { type: "integer", minimum: 1 } } }, additionalProperties: false }],
  },
  create(context) {
    const source = context.sourceCode;
    const file = relative(context.cwd, context.filename).split(sep).join("/");
    const allowed = context.options[0]?.grandfathered?.[file] ?? 0;
    const reads = [];
    const functions = [];
    const faked = new Set();
    const collect = (node) => {
      const clock = realRead(node);
      if (clock !== undefined) reads.push({ node, clock });
      if (node.type === "CallExpression") for (const clock of pinned(node)) faked.add(clock);
    };
    return {
      CallExpression: collect,
      NewExpression: collect,
      ":function"(node) {
        functions.push(node);
      },
      "Program:exit"() {
        // A reason covers the innermost function it sits in; one outside every function covers the file.
        const covered = [];
        for (const comment of source.getAllComments()) {
          if (!REAL_TIME.test(comment.value)) continue;
          const around = functions.filter((fn) => fn.range[0] <= comment.range[0] && comment.range[1] <= fn.range[1]);
          const innermost = around.reduce((best, fn) => (best === undefined || fn.range[1] - fn.range[0] < best.range[1] - best.range[0] ? fn : best), undefined);
          covered.push(innermost === undefined ? [-Infinity, Infinity] : innermost.range);
        }
        const unmarked = reads.filter(
          ({ node, clock }) => !faked.has(clock) && !covered.some(([start, end]) => start <= node.range[0] && node.range[1] <= end),
        );
        unmarked.slice(allowed).forEach(({ node }) =>
          context.report({
            node,
            messageId: "read",
            data: {
              read: source.getText(node.type === "NewExpression" ? node : node.callee) + (node.type === "NewExpression" ? "" : "()"),
              grandfathered: allowed > 0 ? ` packages/conformance/repo/real-clock-grandfathered.txt allows this file ${String(allowed)} and this read is past them.` : "",
            },
          }),
        );
        if (unmarked.length < allowed) {
          context.report({ loc: { line: 1, column: 0 }, messageId: "stale", data: { file, holds: String(unmarked.length), allowed: String(allowed) } });
        }
      },
    };
  },
};

/**
 * The `grandfathered` option of `no-real-clock`, read from `file`: one
 * `<count> <path>` line per test file, `#` lines and blank lines skipped.
 */
export function readGrandfathered(file) {
  const out = {};
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const text = line.trim();
    if (text === "" || text.startsWith("#")) continue;
    const match = /^(\d+)\s+(\S+)$/.exec(text);
    if (match === null) throw new Error(`${file}: '${text}' is not '<count> <path>'`);
    out[match[2]] = Number(match[1]);
  }
  return out;
}

/** The plugin eslint.config.js registers as `hygiene`. */
export default {
  rules: { "listen-zero-then-close": listenZeroThenClose, "no-real-clock": noRealClock },
};
