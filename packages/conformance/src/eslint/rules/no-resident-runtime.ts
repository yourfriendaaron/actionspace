/**
 * `no-resident-runtime` (`ARCH-21a`): on a serverless host an isolate lives
 * for a request and may never be reused, so work hung on a timer, a loop or a
 * listener runs sometimes, on one replica, and stops without a trace.
 * Background work is the host calling `tick`. In an app's `src/` this
 * reports:
 *
 * - `setInterval`, wherever it is named (called, aliased, imported);
 * - `setTimeout` or `setImmediate` called at module level, an immediately
 *   invoked function counting as module level, and one that hands the timer
 *   the function it is called in (`function poll() { …; setTimeout(poll, n) }`);
 * - a loop whose test is always true (`while (true)`, `while (1)`,
 *   `while (!0)`, `for (;;)`) and that nothing leaves: no `return`, no
 *   `yield`, no `break` that targets it, no `throw` the loop does not catch;
 * - `for await` at module level;
 * - a value import of a scheduler, a queue worker, a file watcher, a socket
 *   client, worker threads, child processes or the cluster module
 *   (`packages`), and `watch` or `watchFile` from the filesystem module,
 *   imported by name or called on the module's binding;
 * - `new Worker`, `new WebSocketServer`, `new WebSocket`, `new EventSource`
 *   and the like (`constructors`), and an import of one by name;
 * - a database `LISTEN`: the statement in a tagged template, or handed to
 *   `query`, `execute`, `unsafe` or `raw` as a string, a template, a
 *   concatenation or `{ text }`, and `x.listen("channel", fn)`.
 *
 * `setTimeout` inside a function or a class field (a request's own
 * deadline), a generator's endless loop, and a server's `listen(port)` in
 * the entry adapter are not reported.
 *
 * Not caught: a loop that leaves only on a flag nothing sets; a timer that
 * reschedules itself through a second function; a listener registered at
 * module level with `.on(…)` or `.subscribe(…)`; a timer or worker started
 * inside a package the app imports; a library not on the list; the rest of
 * `ARCH-21`, which reads no code (the filesystem, a connection pool, the
 * machine).
 */

import type { TSESLint, TSESTree } from "@typescript-eslint/utils";
import { isAppCode, namesPackage } from "../app-code.js";
import { childrenOf, nameOf, textOf } from "../ast.js";
import { createRule } from "../create-rule.js";
import { importVisitor, valueNames } from "../imports.js";
import { matchesFile } from "../layout.js";
import { cite } from "../../cite.js";

type Options = [{ paths: string[]; packages: string[]; constructors: string[] }];
type MessageIds = "resident";
type Loop = TSESTree.WhileStatement | TSESTree.DoWhileStatement | TSESTree.ForStatement;

const PACKAGES = [
  "node-cron", "cron", "croner", "node-schedule", "toad-scheduler", "bree", "agenda", "bullmq", "bull",
  "bee-queue", "pg-boss", "graphile-worker", "pg-listen", "chokidar", "worker_threads", "node:worker_threads",
  "child_process", "node:child_process", "cluster", "node:cluster", "piscina", "tinypool", "execa", "ws",
];
const CONSTRUCTORS = ["Worker", "SharedWorker", "WebSocketServer", "WebSocket", "EventSource"];
const FS = new Set(["fs", "node:fs", "fs/promises", "node:fs/promises", "fs-extra"]);
const WATCHERS = new Set(["watch", "watchFile"]);
const TIMERS = new Set(["setTimeout", "setImmediate"]);
const SQL_CALLS = new Set(["query", "execute", "unsafe", "raw"]);
const SQL_TAG = /sql|query|raw|unsafe|^(?:db|pg|tx|client)$/i;
const SERVERS = /^(?:app|server|httpServer|http|https)$/i;
const LISTEN = /^\s*listen\s/i;
const FUNCTIONS = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);
const LOOPS = new Set(["WhileStatement", "DoWhileStatement", "ForStatement", "ForInStatement", "ForOfStatement"]);

type Walked = { type: string } & Record<string, unknown>;
type VisitorKeys = TSESLint.SourceCode.VisitorKeys;
const children = (node: Walked, keys: VisitorKeys): Walked[] => childrenOf(node as unknown as TSESTree.Node, keys) as unknown as Walked[];

/**
 * Whether anything leaves the loop: a `return` or `yield` in its own function,
 * a `break` that targets it (unlabelled and inside no nested loop or switch,
 * or carrying its label), or a `throw` that no `try` inside the loop catches.
 */
function leaves(node: Walked, keys: VisitorKeys, label: string | undefined, nested: boolean, caught: boolean): boolean {
  if (FUNCTIONS.has(node.type)) return false;
  if (node.type === "ReturnStatement" || node.type === "YieldExpression") return true;
  if (node.type === "ThrowStatement") return !caught;
  if (node.type === "BreakStatement") {
    const target = (node as { label?: { name: string } | null }).label?.name;
    return target === undefined ? !nested : target === label;
  }
  if (node.type === "TryStatement") {
    const { block, handler, finalizer } = node as unknown as { block: Walked; handler: Walked | null; finalizer: Walked | null };
    return (
      leaves(block, keys, label, nested, caught || handler !== null) ||
      (handler !== null && leaves(handler, keys, label, nested, caught)) ||
      (finalizer !== null && leaves(finalizer, keys, label, nested, caught))
    );
  }
  const inner = nested || LOOPS.has(node.type) || node.type === "SwitchStatement";
  return children(node, keys).some((child) => leaves(child, keys, label, inner, caught));
}

/** `true`, `1`, `"x"` and `!0`; nothing read at run time. */
function alwaysTrue(node: TSESTree.Expression | null): boolean {
  if (node === null) return true;
  if (node.type === "Literal") return Boolean(node.value);
  return node.type === "UnaryExpression" && node.operator === "!" && node.argument.type === "Literal" && !node.argument.value;
}

/** The leading text of a statement written as a string, a template, a concatenation or `{ text }`. */
function leadingText(node: TSESTree.Node | undefined): string {
  if (node === undefined) return "";
  if (node.type === "Literal") return typeof node.value === "string" ? node.value : "";
  if (node.type === "TemplateLiteral") return node.quasis[0]?.value.cooked ?? "";
  if (node.type === "BinaryExpression" && node.operator === "+") return leadingText(node.left);
  if (node.type !== "ObjectExpression") return "";
  for (const prop of node.properties) {
    if (prop.type === "Property" && prop.key.type === "Identifier" && (prop.key.name === "text" || prop.key.name === "sql")) {
      return leadingText(prop.value);
    }
  }
  return "";
}

export default createRule<Options, MessageIds>({
  name: "no-resident-runtime",
  meta: {
    type: "problem",
    docs: {
      description:
        "App source starts no interval, module-level or self-rescheduling timer, endless loop, scheduler, queue worker, worker thread, child process, watcher, long-lived socket or database LISTEN.",
      enforces: ["ARCH-21a"],
    },
    messages: {
      resident:
        `{{what}} keeps a process resident, and a serverless host keeps none. Do the work in the request, or in a job the host's schedule calls: ${cite("ARCH-21a")}.`,
    },
    schema: [
      {
        type: "object",
        properties: {
          paths: { type: "array", items: { type: "string" } },
          packages: { type: "array", items: { type: "string" } },
          constructors: { type: "array", items: { type: "string" } },
        },
        additionalProperties: false,
      },
    ],
  },
  defaultOptions: [{ paths: ["**/src/**"], packages: PACKAGES, constructors: CONSTRUCTORS }],
  create(context, [options]) {
    if (!isAppCode(context) || !matchesFile(context, options.paths)) return {};
    const constructors = new Set(options.constructors);
    const fsNames = new Set(["fs", "fsp", "fsPromises"]);
    const report = (node: TSESTree.Node, what: string): void => {
      context.report({ node, messageId: "resident", data: { what } });
    };
    const immediatelyInvoked = (node: TSESTree.Node): boolean =>
      node.parent?.type === "CallExpression" && node.parent.callee === node;
    /** The functions a node runs inside, innermost last; one invoked where it is written is not a boundary. */
    const enclosing = (node: TSESTree.Node): TSESTree.Node[] =>
      context.sourceCode.getAncestors(node).filter(
        (ancestor) =>
          (FUNCTIONS.has(ancestor.type) && !immediatelyInvoked(ancestor)) ||
          (ancestor.type === "PropertyDefinition" && !ancestor.static),
      );
    const functionName = (fn: TSESTree.Node): string | undefined => {
      if ((fn.type === "FunctionDeclaration" || fn.type === "FunctionExpression") && fn.id) return fn.id.name;
      const parent = fn.parent;
      if (parent?.type === "VariableDeclarator" && parent.id.type === "Identifier") return parent.id.name;
      return parent?.type === "AssignmentExpression" && parent.left.type === "Identifier" ? parent.left.name : undefined;
    };
    /** Whether a timer's callback is, or calls, a function the timer is set in. */
    const reschedules = (callback: TSESTree.Node | undefined, names: Set<string>): boolean => {
      if (callback === undefined || names.size === 0) return false;
      if (callback.type === "Identifier") return names.has(callback.name);
      if (!FUNCTIONS.has(callback.type)) return false;
      const calls = (node: Walked): boolean =>
        (node.type === "CallExpression" && names.has(nameOf(node["callee"] as TSESTree.Node) ?? "")) || children(node, context.sourceCode.visitorKeys).some(calls);
      return calls((callback as TSESTree.ArrowFunctionExpression).body as unknown as Walked);
    };
    const loop = (node: Loop): void => {
      if (!alwaysTrue(node.test)) return;
      const label = node.parent.type === "LabeledStatement" ? node.parent.label.name : undefined;
      if (!leaves(node.body as unknown as Walked, context.sourceCode.visitorKeys, label, false, false)) report(node, "A loop nothing leaves");
    };

    const imports = importVisitor(({ source, node, typeOnly }) => {
      if (typeOnly) return;
      if (namesPackage(options.packages, source)) return report(node, `'${source}'`);
      if (!FS.has(source)) return;
      if (valueNames(node)?.some((name) => WATCHERS.has(name))) return report(node, "A file watcher");
      if (node.type === "ImportDeclaration") {
        for (const specifier of node.specifiers) if (specifier.type !== "ImportSpecifier") fsNames.add(specifier.local.name);
      }
      const declared = node.parent?.type === "VariableDeclarator" ? node.parent.id : undefined;
      if (declared?.type === "Identifier") fsNames.add(declared.name);
    }) as { CallExpression: (node: TSESTree.CallExpression) => void } & Record<string, (node: never) => void>;

    return {
      ...imports,
      Identifier(node: TSESTree.Identifier) {
        if (node.name !== "setInterval") return;
        const parent = node.parent;
        if (parent.type === "ImportSpecifier" && parent.local === node && parent.imported !== node) return;
        report(node, "'setInterval'");
      },
      ImportSpecifier(node: TSESTree.ImportSpecifier) {
        const name = node.imported.type === "Identifier" ? node.imported.name : node.imported.value;
        const typeOnly = node.importKind === "type" || (node.parent.type === "ImportDeclaration" && node.parent.importKind === "type");
        const source = node.parent.type === "ImportDeclaration" ? node.parent.source.value : "";
        if (typeOnly || namesPackage(options.packages, source)) return;
        if (constructors.has(name) && node.local.name !== name) report(node, `'${name}'`);
      },
      MemberExpression(node: TSESTree.MemberExpression) {
        if (node.computed && textOf(node.property) === "setInterval") report(node, "'setInterval'");
      },
      CallExpression(node: TSESTree.CallExpression) {
        imports.CallExpression(node);
        const name = nameOf(node.callee);
        if (name === undefined) return;
        const first = node.arguments[0];
        if (TIMERS.has(name)) {
          const within = enclosing(node);
          if (within.length === 0) return report(node, "A timer set at module level");
          const names = new Set(within.map(functionName).filter((found): found is string => found !== undefined));
          if (reschedules(first, names)) report(node, "A timer that sets itself again");
          return;
        }
        if (node.callee.type === "MemberExpression") {
          const on = node.callee.object;
          if (WATCHERS.has(name) && on.type === "Identifier" && fsNames.has(on.name)) return report(node, "A file watcher");
          // A channel name and its handler; a server's `listen` takes a port.
          const channel = textOf(first);
          const server = on.type === "Identifier" && SERVERS.test(on.name);
          if (name === "listen" && channel !== undefined && !/^\d+$/.test(channel) && !server && node.arguments.length >= 2) {
            return report(node, "A database LISTEN");
          }
        }
        if (SQL_CALLS.has(name) && LISTEN.test(leadingText(first))) report(node, "A database LISTEN");
      },
      TaggedTemplateExpression(node: TSESTree.TaggedTemplateExpression) {
        // A tag that reads as a query; a translation or markup tag holds prose.
        if (SQL_TAG.test(nameOf(node.tag) ?? "") && LISTEN.test(leadingText(node.quasi))) report(node, "A database LISTEN");
      },
      NewExpression(node: TSESTree.NewExpression) {
        const name = nameOf(node.callee);
        if (name !== undefined && constructors.has(name)) report(node, `'new ${name}'`);
      },
      ForOfStatement(node: TSESTree.ForOfStatement) {
        if (node.await && enclosing(node).length === 0) report(node, "A 'for await' at module level");
      },
      WhileStatement: loop,
      DoWhileStatement: loop,
      ForStatement: loop,
    };
  },
});
