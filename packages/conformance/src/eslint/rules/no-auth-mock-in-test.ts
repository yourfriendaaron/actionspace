/**
 * `no-auth-mock-in-test` (`SEC-27`): a test that replaces the verifier or
 * switches authentication off passes over a pipeline production never runs.
 *
 * In any file, because only test code calls them: a module mock (`vi.mock`,
 * `vi.doMock`, `jest.mock`, `jest.doMock`, `mock.module`) of an
 * authentication module, the capability runtime or a token library; a spy
 * on a verifier by name that is chained to a replacement
 * (`vi.spyOn(verifier, "verify").mockResolvedValue(...)`) or that replaces
 * it outright (`sinon.stub(verifier, "verify")`, once `mockers` names the
 * harness); and a verifier method replaced on an imported binding, by an
 * assignment (`verifier.verify = fake`) or
 * `Object.defineProperty(verifier, "verify", …)`.
 * The kernel's own identity domain is in `allow`: its tests stand in for the
 * provider.
 *
 * In a test, setup or `__mocks__` file: a switch that turns authentication
 * off, as an environment name or an option key. `skipAuth`, `DISABLE_AUTH`
 * and `AUTH_DISABLED` are reported when set to `true`, `"true"`, `1` or
 * `"1"`; `auth`, `requireAuth`, `AUTH_ENABLED` and `AUTH_REQUIRED` when set
 * to `false`, `"false"`, `0` or `"0"`.
 *
 * Not caught: a fake verifier handed in as a dependency, a verifier replaced
 * on an object the file built itself (`options.requireAuth = false` is a
 * switch, not a verifier), a spy kept in a variable and replaced later, a
 * mocked module or spied method under a name not listed (add it to `modules`,
 * `verifiers` or, for the harness itself, `mockers`), a switch under another
 * name or set to a value built elsewhere.
 */

import type { TSESLint, TSESTree } from "@typescript-eslint/utils";
import { createRule } from "../create-rule.js";
import { classifyFile, located, matchesFile } from "../layout.js";
import { calleeOf, keyOf, memberOf, nameOf, textOf } from "../ast.js";
import { importTarget } from "../paths.js";
import { cite } from "../../cite.js";

type Options = [{ tests?: string[]; modules: string[]; allow: string[]; verifiers: string[]; mockers?: string[] }];
type MessageIds = "authModuleMocked" | "verifierSpied" | "verifierReplaced" | "authSwitchedOff";

const MOCKERS = new Set(["vi", "jest", "mock"]);
const MODULE_MOCKS = new Set(["mock", "doMock", "module", "unstable_mockModule"]);
const REPLACEMENT = /^mock(?:Return|Resolved|Rejected|Implementation)/;
const MODULES = [
  "jose", "jsonwebtoken", "@yourfriendaaron/capability", "@yourfriendaaron/capability/jwt",
  "**/src/auth", "**/src/auth/**", "**/src/authn", "**/src/authn/**",
  "**/src/identity", "**/src/identity/**",
  "**/auth", "**/authn", "**/auth-*", "**/*-auth", "**/authenticate*", "**/jwt", "**/verifier",
];
const VERIFIERS = [
  "verify", "jwtVerify", "verifyJwt", "verifyToken", "verifyAccessToken", "verifyBearer",
  "verifySession", "verifyRequest", "authenticate", "requireAuth", "requireScope",
  "requireSession", "requirePrincipal", "getSession", "getPrincipal", "checkScope",
];
const OFF_BEFORE = new Set(["disable", "disabled", "skip", "bypass", "no"]);
const OFF_AFTER = new Set(["disabled", "skip", "skipped", "bypass", "bypassed", "off"]);
const ON_BEFORE = new Set(["require", "required", "enable", "enabled"]);
const ON_AFTER = new Set(["enabled", "required"]);
const AUTH = new Set(["auth", "authn", "authz", "authentication", "authorization"]);

/**
 * `off` for a name that switches authentication off when truthy (`skipAuth`,
 * `NEXT_PUBLIC_AUTH_DISABLED`), `on` for one that does when falsy (`auth`,
 * `requireAuth`, `AUTH_ENABLED`). `skipAuthors` is neither.
 */
function switchKind(name: string): "off" | "on" | undefined {
  const words = name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase().split(/[_\-.]+/);
  const pair = (before: ReadonlySet<string>, after: ReadonlySet<string>): boolean =>
    words.some((word, i) => {
      const next = words[i + 1] ?? "";
      return (before.has(word) && AUTH.has(next)) || (AUTH.has(word) && after.has(next));
    });
  if (pair(OFF_BEFORE, OFF_AFTER)) return "off";
  if (pair(ON_BEFORE, ON_AFTER) || name === "auth") return "on";
  return undefined;
}

/** Whether the value written to a switch of this kind turns authentication off. */
function turnsOff(kind: "off" | "on", value: TSESTree.Node | undefined): boolean {
  if (value?.type !== "Literal") return false;
  const written = String(value.value).toLowerCase();
  return kind === "off" ? written === "true" || written === "1" : written === "false" || written === "0";
}

export default createRule<Options, MessageIds>({
  name: "no-auth-mock-in-test",
  meta: {
    type: "problem",
    docs: {
      description: "No test mocks an authentication module, replaces a verifier through a spy, or switches authentication off.",
      enforces: ["SEC-27"],
    },
    messages: {
      authModuleMocked:
        `This test mocks '{{name}}', which authenticates the caller. Mint a valid principal from the capability runtime's ./testing subpath and let the real verifier run: ${cite("SEC-27")}.`,
      verifierSpied:
        `This spy replaces '{{name}}', which authenticates the caller. Mint a valid principal from the capability runtime's ./testing subpath and let the real verifier run: ${cite("SEC-27")}.`,
      verifierReplaced:
        `This replaces '{{name}}', which authenticates the caller. Mint a valid principal from the capability runtime's ./testing subpath and let the real verifier run: ${cite("SEC-27")}.`,
      authSwitchedOff:
        `'{{name}}' is set to a value that switches authentication off. Mint a valid principal from the capability runtime's ./testing subpath instead: ${cite("SEC-27")}.`,
    },
    schema: [
      {
        type: "object",
        properties: {
          tests: { type: "array", items: { type: "string" } },
          modules: { type: "array", items: { type: "string" } },
          allow: { type: "array", items: { type: "string" } },
          verifiers: { type: "array", items: { type: "string" } },
          mockers: { type: "array", items: { type: "string" } },
        },
        additionalProperties: false,
      },
    ],
  },
  defaultOptions: [
    {
      modules: MODULES,
      allow: ["**/apps/kernel/src/identity", "**/apps/kernel/src/identity/**"],
      verifiers: VERIFIERS,
      mockers: [...MOCKERS],
    },
  ],
  create(context, [options]) {
    const verifiers = new Set(options.verifiers);
    const mockers = new Set(options.mockers ?? MOCKERS);
    const switches = located(context, options.tests, classifyFile(context).isTest);
    const off = (node: TSESTree.Node, name: string, value: TSESTree.Node | undefined): void => {
      const kind = switches ? switchKind(name) : undefined;
      if (kind !== undefined && turnsOff(kind, value)) context.report({ node, messageId: "authSwitchedOff", data: { name } });
    };
    /** The module a binding was imported from, so a replacement lands on what production reads. */
    const imported = (id: TSESTree.Identifier): boolean => {
      for (
        let scope: TSESLint.Scope.Scope | null = context.sourceCode.getScope(id);
        scope !== null;
        scope = scope.upper
      ) {
        const variable = scope.set.get(id.name);
        if (variable === undefined) continue;
        return variable.defs.some((definition) => definition.type === "ImportBinding");
      }
      return false;
    };

    return {
      CallExpression(node: TSESTree.CallExpression) {
        const callee = node.callee;
        const [first, second] = node.arguments;
        if (calleeOf(node) === "defineProperty" && first?.type === "Identifier" && imported(first)) {
          const name = textOf(second);
          if (name !== undefined && verifiers.has(name)) {
            context.report({ node, messageId: "verifierReplaced", data: { name } });
          }
        }
        if (callee.type !== "MemberExpression" || !mockers.has(nameOf(callee.object) ?? "")) return;
        const method = memberOf(callee);
        if (method !== undefined && MODULE_MOCKS.has(method)) {
          // `vi.mock(import("./auth"))` names the module the same way.
          const name = textOf(first?.type === "ImportExpression" ? first.source : first);
          if (name === undefined) return;
          const target = importTarget(context.filename, name).replace(/\.(?:m|c)?[jt]sx?$/, "");
          if (matchesFile(context, options.modules, target) && !matchesFile(context, options.allow, target)) {
            context.report({ node, messageId: "authModuleMocked", data: { name } });
          }
        } else if (method === "spyOn") {
          const name = textOf(second);
          const chained = node.parent.type === "MemberExpression" && node.parent.object === node ? memberOf(node.parent) : undefined;
          // A bare spy only observes; the real verifier still runs.
          if (name !== undefined && verifiers.has(name) && REPLACEMENT.test(chained ?? "")) {
            context.report({ node, messageId: "verifierSpied", data: { name } });
          }
        } else if (method === "stub") {
          // A `stub(verifier, "verify")` replaces the method by itself: no
          // chain to read.
          const name = textOf(second);
          if (name !== undefined && verifiers.has(name)) {
            context.report({ node, messageId: "verifierSpied", data: { name } });
          }
        } else if (method === "stubEnv") {
          const name = textOf(first);
          if (name !== undefined) off(node, name, second);
        }
      },
      AssignmentExpression(node: TSESTree.AssignmentExpression) {
        const left = node.left;
        if (left.type === "MemberExpression") {
          // `verifier.verify = fake`: the object is an imported binding, so the
          // replacement lands on what production reads.
          const replaced = memberOf(left);
          if (
            replaced !== undefined &&
            verifiers.has(replaced) &&
            left.object.type === "Identifier" &&
            imported(left.object)
          ) {
            context.report({ node, messageId: "verifierReplaced", data: { name: replaced } });
          }
        }
        if (left.type !== "MemberExpression" || left.object.type !== "MemberExpression") return;
        if (nameOf(left.object) !== "env") return;
        const name = memberOf(left);
        if (name !== undefined) off(node, name, node.right);
      },
      Property(node: TSESTree.Property) {
        if (node.parent.type !== "ObjectExpression") return;
        const name = keyOf(node);
        if (name !== undefined) off(node, name, node.value);
      },
    };
  },
});
