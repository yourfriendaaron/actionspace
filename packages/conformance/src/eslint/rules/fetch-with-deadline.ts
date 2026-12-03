/**
 * `fetch-with-deadline` (`ARCH-21b`): a `fetch` with no deadline waits as
 * long as the target likes, and one stalled target hangs every call queued
 * behind it. In an app's `src/`, the kernel and its connectors included,
 * this reports:
 *
 * - `fetch(…)`, bare or on `globalThis`, `window` or `self`, unless the
 *   bare name is a function the file defines (a function declaration, or a
 *   binding initialised with a function): that is no HTTP client;
 * - in a connectors directory, `x.fetch(…)` on any object: there a `fetch`
 *   member is the injected HTTP client (`deps.fetch`);
 * - `AbortSignal.timeout(…)`, the platform's deadline, which cannot be
 *   cleared, never stops a trickling body, and gives no retry or
 *   `outbound_call_failed` line.
 *
 * The `paths` option replaces that scope: a package that makes outbound
 * calls on an app's behalf (in this repository, every `packages/<name>/src/`) is
 * named there, tests still outside. Browser code is held by the browser
 * check below alone, whatever `paths` names.
 *
 * The fix is `fetchWithDeadline` from `@yourfriendaaron/capability`, which
 * takes an injected client as its `fetch` option. A call this rule refuses
 * that is bounded some other way (a vendor SDK's own timeout, an adapter
 * that already races a deadline) is allowed by an `allow` entry
 * `{ file, call, reason }`, `call` being `fetch` or `AbortSignal.timeout`;
 * the reason names the bound. An entry
 * with no reason, or whose `file` or `call` is a bare wildcard, allows
 * nothing and is itself reported. Tests are outside the rule.
 *
 * In browser code (`DSN-20`: an app's `ui/` and the design system's `src/`)
 * a bare `fetch(…)`, or one on `globalThis`, `window` or `self`, is
 * reported instead: a UI read goes through the live client, which joins a
 * default timeout to the caller's signal. The live client (`src/live/**`)
 * and the poll (`src/poll.ts`) are the sanctioned paths and are exempt; the
 * `ui` and `exempt` options replace that scope.
 *
 * Not caught: `x.fetch(…)` outside a connectors directory, where the name is
 * as often a repository method; `fetch` kept under another name or
 * destructured from `globalThis`; a vendor SDK or HTTP client import (its
 * timeout is the adapter's to set); a call made inside a package the app
 * imports, unless `paths` names it.
 */

import { ASTUtils, TSESLint, type TSESTree } from "@typescript-eslint/utils";
import { ALLOW_SCHEMA, type AllowEntry, allowFor, isAppCode } from "../app-code.js";
import { nameOf } from "../ast.js";
import { createRule } from "../create-rule.js";
import { classifyFile, layoutOf, layoutSetting, located, matchesFile, rulePath } from "../layout.js";
import { DESIGN_SYSTEM_SOURCE, READ_PATHS, UI_OPTION_PROPERTIES, inUi } from "../ui-scope.js";
import { cite } from "../../cite.js";

type Options = [{ paths?: string[]; connectors?: string[]; allow: AllowEntry[]; ui?: string[]; exempt?: string[] }];
type MessageIds = "bareFetch" | "platformTimeout" | "uiFetch" | "faultyAllow";

const GLOBALS = new Set(["globalThis", "window", "self"]);
const SUFFIX = `${cite("ARCH-21b")}.`;

export default createRule<Options, MessageIds>({
  name: "fetch-with-deadline",
  meta: {
    type: "problem",
    docs: {
      description:
        "In an app's src/, an outbound HTTP call goes through fetchWithDeadline, never a bare fetch or AbortSignal.timeout, or carries an allow entry naming its bound; in browser code, a read goes through the live client.",
      enforces: ["ARCH-21b", "DSN-20"],
    },
    messages: {
      bareFetch:
        `'{{call}}' has no deadline: a stalled target hangs this call and every one behind it. Call fetchWithDeadline from @yourfriendaaron/capability (an injected client goes in its fetch option), or give this file an allow entry naming the bound: ${SUFFIX}`,
      platformTimeout:
        `'AbortSignal.timeout' is no deadline an outbound call may rest on: it cannot be cleared, it never stops a body that trickles, and it gives no retry or outbound_call_failed line. Call fetchWithDeadline from @yourfriendaaron/capability, or for a client that is not fetch, a cleared setTimeout: ${SUFFIX}`,
      uiFetch:
        `'{{call}}' in browser code has no deadline and is never aborted when a newer read supersedes it. Read through the live client of @yourfriendaaron/design-system/live, which joins a default timeout to the caller's signal, or give this file an allow entry naming the bound: ${cite("DSN-20")}.`,
      faultyAllow:
        `The allow entry for '{{call}}' in '{{file}}' {{fault}}, so it allows nothing. Name the file and the call, and say what bounds it: ${SUFFIX}`,
    },
    schema: [
      {
        type: "object",
        properties: {
          paths: { type: "array", items: { type: "string" } },
          connectors: { type: "array", items: { type: "string" } },
          allow: ALLOW_SCHEMA,
          ...UI_OPTION_PROPERTIES,
        },
        additionalProperties: false,
      },
    ],
  },
  defaultOptions: [{ allow: [] }],
  create(context, [options]) {
    const here = classifyFile(context);
    const browser = inUi(context, options, READ_PATHS);
    // Browser code is held by the browser check alone, so the live client stays exempt under `paths`.
    const browserScope = located(context, options.ui, here.layer === "ui" || matchesFile(context, [DESIGN_SYSTEM_SOURCE]));
    const server =
      !browserScope &&
      (options.paths === undefined ? isAppCode(context) && inAppSource(context, here.app) : !here.isTest && matchesFile(context, options.paths));
    if (!browser && !server) return {};
    const inConnector = !browser && located(context, options.connectors, here.layer === "connector");
    const { faulty, allowed } = allowFor(options.allow, context);

    const unbounded = (callee: TSESTree.Node): boolean => {
      if (callee.type === "Identifier") return callee.name === "fetch" && !localFunction(context.sourceCode.getScope(callee), callee.name);
      if (callee.type !== "MemberExpression" || nameOf(callee) !== "fetch") return false;
      return inConnector || (callee.object.type === "Identifier" && GLOBALS.has(callee.object.name));
    };

    return {
      Program(node: TSESTree.Program) {
        for (const { entry, fault } of faulty) {
          context.report({ node, messageId: "faultyAllow", data: { call: entry.call, file: entry.file, fault } });
        }
      },
      CallExpression(node: TSESTree.CallExpression) {
        if (!browser && platformTimeout(node.callee) && !allowed("AbortSignal.timeout")) {
          context.report({ node, messageId: "platformTimeout" });
          return;
        }
        if (!unbounded(node.callee) || allowed("fetch")) return;
        context.report({ node, messageId: browser ? "uiFetch" : "bareFetch", data: { call: context.sourceCode.getText(node.callee) } });
      },
    };
  },
});

/**
 * A function this file defines under the name: a function declaration, or a
 * binding initialised with a function. It is no HTTP client; a parameter or
 * a binding to anything else (`options.fetch ?? globalThis.fetch`) may be one.
 */
function localFunction(scope: TSESLint.Scope.Scope, name: string): boolean {
  const definition = ASTUtils.findVariable(scope, name)?.defs[0];
  if (definition === undefined) return false;
  if (definition.type === TSESLint.Scope.DefinitionType.FunctionName) return true;
  if (definition.type !== TSESLint.Scope.DefinitionType.Variable) return false;
  const init = definition.node.init;
  return init?.type === "ArrowFunctionExpression" || init?.type === "FunctionExpression";
}

/** `AbortSignal.timeout`, bare or on `globalThis`. */
function platformTimeout(callee: TSESTree.Node): boolean {
  if (callee.type !== "MemberExpression" || nameOf(callee) !== "timeout") return false;
  const owner = callee.object;
  if (owner.type === "Identifier") return owner.name === "AbortSignal";
  return owner.type === "MemberExpression" && nameOf(owner) === "AbortSignal" && owner.object.type === "Identifier" && GLOBALS.has(owner.object.name);
}

/** Below `apps/<app>/src/`: an app's config files and `ui/` are not its server source. */
function inAppSource(context: Parameters<typeof layoutSetting>[0] & { filename: string }, app: string | undefined): boolean {
  if (app === undefined) return false;
  const apps = layoutOf(layoutSetting(context)).apps.replace(/^\/+|\/+$/g, "");
  const path = rulePath(context, context.filename);
  return path.includes(`/${apps}/${app}/src/`) || path.startsWith(`${apps}/${app}/src/`);
}
