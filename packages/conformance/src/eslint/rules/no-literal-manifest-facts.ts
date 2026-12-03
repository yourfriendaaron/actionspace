/**
 * `no-literal-manifest-facts` (`SEC-19`): a version or range is owned by the
 * manifest or lockfile that declares it, and Renovate moves it there. A test
 * that compares that field to a version literal restates the fact, so every
 * correct upgrade turns it red: a package's peer range held to `"^5.105.3"`
 * fails the pull request that bumps it. `SEC-19` brings every dependency
 * update in as a pull request through the gate, so a test that cannot pass a
 * correct one blocks the path the rule requires. The test derives its expectation from the owner instead: the
 * peer range from the devDependency pin beside it (`` `^${pin}` ``), the
 * lockfile entry from the manifest's specifier.
 *
 * In a test file, this reports:
 *
 * - `expect(x).toBe | toEqual | toStrictEqual | toMatch | toContain(v)`
 *   where `x` reads a manifest's dependency field (`dependencies`,
 *   `devDependencies`, `peerDependencies`, `optionalDependencies`,
 *   `overrides`, `resolutions`, `pnpm`, `catalog`), `engines`,
 *   `packageManager` or `version`, and `v` is a version or range written in
 *   the file (directly or through a `const`);
 * - the same matchers over a subject whose name says it is a lockfile
 *   (`lockfile`, `pnpmLock`, `lock`), with a literal naming `name@1.2.3`.
 *
 * Not reported: an expectation built from a variable the test read
 * (`` `^${pin}` ``, `pin`), a negated matcher, and a fixture manifest the test
 * wrote itself whose literal it then reads back (the fixture owns that
 * version, so name the subject something other than a manifest field, or
 * carry a disable whose reason says the test owns the manifest).
 *
 * Not caught: a version held under another name (`const floor = "5.1.0"`
 * compared to `pkg.peer`), a version inside an object literal handed to
 * `toEqual`, and a version compared outside `expect`.
 */

import type { TSESTree } from "@typescript-eslint/utils";
import { createRule } from "../create-rule.js";
import { expectationOf, literalValue, TEST_FILES } from "../expectation.js";
import { memberOf, nameOf, textOf } from "../ast.js";
import { matchesFile } from "../layout.js";
import { cite } from "../../cite.js";

type Options = [{ tests?: string[] }];
type MessageIds = "manifestLiteral" | "lockfileLiteral";

const MATCHERS = new Set(["toBe", "toEqual", "toStrictEqual", "toMatch", "toContain"]);
const MANIFEST_FIELDS = new Set([
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
  "overrides",
  "resolutions",
  "catalog",
  "catalogs",
  "engines",
  "packageManager",
  "version",
]);
const LOCKFILE_NAMES = /^(?:lock|lockfile|lockFile|pnpmLock|pnpmLockfile|packageLock|yarnLock)$/;
/** `1.2`, `1.2.3`, `^1.2.3`, `~1.2.3`, `>=1.2.3 <2`, `npm:pkg@^1.2.3`, `pnpm@10.1.0`, `v20.1.0`. */
const VERSION = /^(?:npm:)?(?:@?[\w./-]+@)?(?:[~^]|[<>]=?|=)?\s*v?\d+\.\d+(?:\.\d+)?(?:[-+][\w.]+)?(?:\s*(?:\|\||-|[<>]=?)\s*v?\d[\w.+-]*)*$/;
const PINNED_NAME = /@\d+\.\d+\.\d+/;

/** The member names a subject reads, outermost last: `pkg.peerDependencies["x"]` reads `peerDependencies` and `x`. */
function membersOf(node: TSESTree.Node): string[] {
  const out: string[] = [];
  let current: TSESTree.Node | undefined = node;
  while (current !== undefined) {
    if (current.type === "ChainExpression" || current.type === "TSNonNullExpression" || current.type === "TSAsExpression") {
      current = current.expression;
    } else if (current.type === "MemberExpression") {
      const name = memberOf(current);
      if (name !== undefined) out.push(name);
      current = current.object;
    } else if (current.type === "CallExpression") {
      current = current.callee;
    } else {
      if (current.type === "Identifier") out.push(current.name);
      current = undefined;
    }
  }
  return out;
}

export default createRule<Options, MessageIds>({
  name: "no-literal-manifest-facts",
  meta: {
    type: "problem",
    docs: {
      description: "A test derives a version or range from the manifest or lockfile that owns it, never restates it as a literal.",
      enforces: ["SEC-19"],
    },
    messages: {
      manifestLiteral:
        `'{{subject}}' is compared to the literal '{{literal}}', a version its manifest owns: the next correct upgrade turns this red. Derive the expectation from the owning field (the devDependency pin beside a peer, \`^\${pin}\`): ${cite("SEC-19")}.`,
      lockfileLiteral:
        `The lockfile is checked for the literal '{{literal}}', a version the manifest and lockfile own: the next correct upgrade turns this red. Build the expectation from the manifest's pin: ${cite("SEC-19")}.`,
    },
    schema: [{ type: "object", properties: { tests: { type: "array", items: { type: "string" } } }, additionalProperties: false }],
  },
  defaultOptions: [{}],
  create(context, [options]) {
    if (!matchesFile(context, options.tests ?? TEST_FILES)) return {};
    return {
      CallExpression(node: TSESTree.CallExpression) {
        const expectation = expectationOf(node);
        if (expectation === undefined || expectation.negated || !MATCHERS.has(expectation.matcher)) return;
        const literal = literalValue(context, expectation.expected);
        if (literal === undefined) return;
        const text = textOf(literal.value);
        if (text === undefined) return;
        const members = membersOf(expectation.subject);
        const subject = context.sourceCode.getText(expectation.subject);
        if (VERSION.test(text.trim()) && members.some((name) => MANIFEST_FIELDS.has(name))) {
          context.report({ node, messageId: "manifestLiteral", data: { subject, literal: text } });
        } else if (PINNED_NAME.test(text) && LOCKFILE_NAMES.test(nameOf(expectation.subject) ?? members.at(-1) ?? "")) {
          context.report({ node, messageId: "lockfileLiteral", data: { literal: text } });
        }
      },
    };
  },
});
