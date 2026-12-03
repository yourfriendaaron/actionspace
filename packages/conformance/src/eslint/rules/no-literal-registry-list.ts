/**
 * `no-literal-registry-list` (`SEC-19`): the kernel package owns its
 * registry, its scopes, its audit actions, its operator subjects and its
 * routes, and every release may add to them. An adopter test that holds one
 * of those sets to a list written in the test restates it, so a new kernel
 * capability turns the adopter red with nothing wrong, and the kernel's
 * update, a pull request through the gate (`SEC-19`), cannot pass. The test derives the
 * set from what the package exports instead (`ALL_KERNEL_SCOPES`,
 * `KERNEL_ORDINARY_CEILING`, `ADMIN_PAGE_SCOPES`,
 * `TOKENLESS_PRE_AUTH_ACTIONS`, `TOKENLESS_OPERATOR_ACTIONS`, `NON_PROBLEM_ROUTES`,
 * `KERNEL_SURFACE_OMISSIONS`, the pages' `*_ACTIONS` maps, a `Registry` the
 * package's `declare…Capabilities` filled) and adds or removes only the
 * adopter's own entries.
 *
 * In a test file of a package outside `owners` (`@yourfriendaaron/*`: the
 * packages that own these sets hold them exactly in their own tests), this
 * reports:
 *
 * - `expect(x).toEqual | toStrictEqual(list)` where `list` is an array
 *   literal of two or more static strings (or tuples of them), directly,
 *   through a `const`, in `new Set([…])` or sorted, and some entry, or some
 *   part of a tuple, is whole one the kernel owns: a scope
 *   (`kernel:signing_key.read`), an audit action (`kernel.grant_role`), an
 *   operator subject (`operator:cold-start`) or an admin route (`/admin…`,
 *   `POST /admin/…`), or matches a pattern of `owned`;
 * - `expect(x).toHaveLength(n)` with `n` above one, where a word of a name
 *   the subject reads is one of those sets (`scope`, `capability`,
 *   `registry`, `route`, `story`, `ceiling`, `allowlist`, `descriptor`,
 *   `serialize`).
 *
 * The subject's names are the identifiers and member names it is built
 * from, split into words at case and underscore boundaries, outside any
 * callback: `spend.filter((entry) => entry.capability === …)` reads `spend`,
 * not a capability set, and `history` holds no `story`.
 *
 * What passes, because it is the test's own scenario, not a package's set:
 *
 * - a list of the adopter's own entries, and one whose kernel names are only
 *   part of an entry the test composed (`kernel.grant_role:denied`,
 *   `kernel.admin https://…`);
 * - a list that repeats an entry: a set holds each once, so it is a
 *   sequence of events;
 * - a subject that reads the scenario's records (`rows`, `audits`, `events`,
 *   `entries`, `records`, a `log`, `feed`, `trail` or `history`, `calls`,
 *   `requests`, `deliveries`), a list or a count;
 * - a subject handed the expected kernel entries itself as literals
 *   (`expect(dedupe(["kernel.admin", …])).toEqual([…])`).
 *
 * A test may still pin a set the package owns where it is a security
 * tripwire that must fail when the package widens it; such a pin carries a
 * disable whose reason says why it is held exactly ("Disables").
 *
 * A test reads a page by what it is, never by where a package's markup puts
 * it: a link or control is found by its role and name, its `href` or its
 * `data-*` hook, not as the page's first `<a>`, `nth()` element or match
 * index. A package's page gains elements above the adopter's (a header, a
 * brand link), so an order-based read picks the wrong one. The rule does not
 * read selectors; review holds this.
 *
 * Not caught: a list with no kernel-owned entry under a name the vocabulary
 * misses, a count whose subject the vocabulary misses, a set compared item
 * by item, a record keyed by route compared through `Object.keys` of a
 * literal, a count held through `.size` and `toBe`, and a package's set read
 * through a subject named for records. Caught though the test's own: a
 * kernel table (`kernel.access_invite`) reads as an audit action, so a list
 * of the tables an adopter's script writes carries a disable naming why.
 */

import type { TSESLint, TSESTree } from "@typescript-eslint/utils";
import { createRule } from "../create-rule.js";
import { childrenOf, textOf, withoutTypeWrappers } from "../ast.js";
import { expectationOf, literalValue, packageNameOf, staticStrings, TEST_FILES } from "../expectation.js";
import { matchesFile } from "../layout.js";
import { cite } from "../../cite.js";

type Options = [{ tests?: string[]; owned?: string[]; owners?: string[] }];
type MessageIds = "literalList" | "literalCount";

/** Words a count's subject is read by: the sets a package declares. */
const VOCABULARY = /^(?:scope|capabilit|registr|route|ceiling|allowlist|descriptor|serializ)|^stor(?:y|ies)$/;
/** Words naming the scenario's own records: what it wrote or saw, never a set a package declares. */
const RECORDS = /^(?:rows|records|audits|events|entries|trail|log|logs|feed|history|calls|requests|deliveries)$/;
/** The packages that declare those sets: their own tests hold their own sets, and release with them. */
const OWNERS = ["@yourfriendaaron/"];
/**
 * Entries the kernel package owns, each whole: its scopes
 * (`kernel:signing_key.read`), its audit actions (`kernel.rotate_signing_key`),
 * its operator subjects (`operator:cold-start`) and its admin routes
 * (`POST /admin/kill-switch/freeze`).
 */
const OWNED = [
  "^kernel:[a-z0-9_.-]+$",
  "^kernel\\.[a-z0-9_]+$",
  "^operator:[a-z0-9-]+$",
  "^(?:(?:GET|POST|PUT|PATCH|DELETE) )?/admin(?:/\\S*)?$",
];

type Context = Readonly<TSESLint.RuleContext<MessageIds, Options>>;

/** Each element's static strings: one for a string, one per part for a tuple. */
function partsOf(list: TSESTree.Node): string[][] {
  if (list.type !== "ArrayExpression") return [];
  return list.elements.map((element) => {
    const value = withoutTypeWrappers(element);
    const text = textOf(value);
    if (text !== undefined) return [text];
    return value === undefined ? [] : partsOf(value).flat();
  });
}

/** The words of a name: `ENUMERATED_GRANT` and `enumeratedGrant` are `enumerated`, `grant`. */
function wordsOf(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter((word) => word.length > 0)
    .map((word) => word.toLowerCase());
}

/** The words of the names `node` is built from and the strings written in it, outside any callback. */
function namesIn(context: Context, node: TSESTree.Node): { words: string[]; strings: Set<string> } {
  const words: string[] = [];
  const strings = new Set<string>();
  const keys = context.sourceCode.visitorKeys;
  const visit = (current: TSESTree.Node): void => {
    if (current.type === "ArrowFunctionExpression" || current.type === "FunctionExpression") return;
    if (current.type === "Identifier") words.push(...wordsOf(current.name));
    if (current.type === "MemberExpression" && current.computed) {
      const key = textOf(current.property);
      if (key !== undefined) words.push(...wordsOf(key));
    }
    const text = textOf(current);
    if (text !== undefined) strings.add(text);
    for (const child of childrenOf(current, keys)) visit(child);
  };
  visit(node);
  return { words, strings };
}

export default createRule<Options, MessageIds>({
  name: "no-literal-registry-list",
  meta: {
    type: "problem",
    docs: {
      description: "An adopter test derives a registry, scope, route or story set from the package that owns it, never pins it to a literal list.",
      enforces: ["SEC-19"],
    },
    messages: {
      literalList:
        `'{{subject}}' is held to a list written in this test ({{count}} entries), a set the package that declares it owns: its next release turns this red. Derive the expected set from that package's exports and add or remove only your own entries; a set this test owns carries a disable naming why: ${cite("SEC-19")}.`,
      literalCount:
        `'{{subject}}' is held to the count {{count}}, a size the package that declares the set owns: its next release turns this red. Compare it to the derived set instead: ${cite("SEC-19")}.`,
    },
    schema: [
      {
        type: "object",
        properties: {
          tests: { type: "array", items: { type: "string" } },
          owned: { type: "array", items: { type: "string" } },
          owners: { type: "array", items: { type: "string" } },
        },
        additionalProperties: false,
      },
    ],
  },
  defaultOptions: [{}],
  create(context, [options]) {
    if (!matchesFile(context, options.tests ?? TEST_FILES)) return {};
    const name = packageNameOf(context.filename);
    if (name !== undefined && (options.owners ?? OWNERS).some((owner) => name.startsWith(owner))) return {};
    const owned = [...OWNED, ...(options.owned ?? [])].map((source) => new RegExp(source));
    return {
      CallExpression(node: TSESTree.CallExpression) {
        const expectation = expectationOf(node);
        if (expectation === undefined || expectation.negated) return;
        const subject = context.sourceCode.getText(expectation.subject);
        const names = namesIn(context, expectation.subject);
        if (names.words.some((word) => RECORDS.test(word))) return;
        if (expectation.matcher === "toHaveLength") {
          const count = expectation.expected;
          if (count?.type === "Literal" && typeof count.value === "number" && count.value > 1 && names.words.some((word) => VOCABULARY.test(word))) {
            context.report({ node, messageId: "literalCount", data: { subject, count: String(count.value) } });
          }
          return;
        }
        if (expectation.matcher !== "toEqual" && expectation.matcher !== "toStrictEqual") return;
        const literal = literalValue(context, expectation.expected);
        if (literal === undefined) return;
        const entries = staticStrings(literal.value);
        if (entries === undefined || entries.length < 2) return;
        if (new Set(entries).size < entries.length) return;
        const kernelOwned = partsOf(literal.value).flat().filter((part) => owned.some((pattern) => pattern.test(part)));
        if (kernelOwned.length === 0 || kernelOwned.every((part) => names.strings.has(part))) return;
        context.report({ node, messageId: "literalList", data: { subject, count: String(entries.length) } });
      },
    };
  },
});
