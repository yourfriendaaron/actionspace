/**
 * `no-zoneless-time-format` (`DSN-26`): a time formatted without a zone
 * renders in the browser's zone, which is not the person's stored zone on a
 * shared or travelling machine, and a range across a clock change shows one
 * offset for both ends. In an app's `ui/` and the design system's `src/`,
 * this reports:
 *
 * - `toLocaleDateString` and `toLocaleTimeString`, and `toLocaleString` on a
 *   `new Date(…)` or on a receiver whose name reads as a time (`date`,
 *   `createdAt`, `due_at`, `startTime`), or with date or time fields in its
 *   options, when its options carry no `timeZone`;
 * - `Intl.DateTimeFormat`, called or constructed, with no `timeZone` in its
 *   options;
 * - `toTimeString` and `toDateString`, which take no zone;
 * - `resolvedOptions().timeZone`, the browser's zone read in place of the
 *   stored one.
 *
 * The fix is `formatInZone` or `formatRangeInZone` under `ZoneProvider`,
 * which reads the user's stored IANA zone. The zone module
 * (`src/zone.tsx`) is the sanctioned path and is exempt.
 *
 * Not caught: a `toLocaleString` on a date held under a name that does not
 * read as one, a formatter kept under another name, a date library's own
 * formatter, options held in a variable or spread (they pass).
 */

import type { TSESTree } from "@typescript-eslint/utils";
import { keyOf, nameOf, objectFacts, withoutTypeWrappers } from "../ast.js";
import { createRule } from "../create-rule.js";
import { UI_OPTION_PROPERTIES, type UiOptions, inUi } from "../ui-scope.js";
import { cite } from "../../cite.js";

type Options = [UiOptions];
type MessageIds = "zoneless" | "browserZone";

const SANCTIONED = ["**/design-system/src/zone.tsx", "**/design-system/src/zone.ts"];
const DATE_ONLY = new Set(["toLocaleDateString", "toLocaleTimeString"]);
const NO_ZONE = new Set(["toTimeString", "toDateString"]);
/** A name that reads as a time: the whole name, or its suffix behind an underscore or a camel hump (`startDate`), read case-sensitively, so `format`, `stat`, `lat`, `update`, `mandate`, `candidate` and `validate` do not. */
const TIME_NAME = /^(?:date|time|day|when|timestamp)$|_(?:at|date|time|day|when|timestamp)$|[a-z](?:Date|Time|Day|When|Timestamp)$/;
const CAMEL_AT = /[a-z]At$/;
const TIME_FIELDS = new Set(["dateStyle", "timeStyle", "year", "month", "day", "weekday", "hour", "minute", "second", "timeZoneName", "era"]);

export default createRule<Options, MessageIds>({
  name: "no-zoneless-time-format",
  meta: {
    type: "problem",
    docs: {
      description: "A time in browser code is formatted in the person's stored IANA zone, never the browser's.",
      enforces: ["DSN-26"],
    },
    messages: {
      zoneless:
        `'{{call}}' formats in the browser's zone, not the person's stored one. Format with formatInZone or formatRangeInZone under ZoneProvider, which read the stored IANA zone: ${cite("DSN-26")}.`,
      browserZone:
        `resolvedOptions().timeZone is the browser's zone, not the person's stored one. Read the stored zone with useZone: ${cite("DSN-26")}.`,
    },
    schema: [{ type: "object", properties: UI_OPTION_PROPERTIES, additionalProperties: false }],
  },
  defaultOptions: [{}],
  create(context, [options]) {
    if (!inUi(context, options, SANCTIONED)) return {};

    const intlFormat = (node: TSESTree.CallExpression | TSESTree.NewExpression): void => {
      const callee = node.callee;
      const isIntl =
        callee.type === "MemberExpression" &&
        nameOf(callee) === "DateTimeFormat" &&
        callee.object.type === "Identifier" &&
        callee.object.name === "Intl";
      if (isIntl && !carriesZone(node.arguments[1])) {
        context.report({ node, messageId: "zoneless", data: { call: "Intl.DateTimeFormat" } });
      }
    };

    return {
      NewExpression: intlFormat,
      CallExpression(node: TSESTree.CallExpression) {
        intlFormat(node);
        const callee = node.callee;
        if (callee.type !== "MemberExpression") return;
        const method = nameOf(callee);
        if (method === undefined) return;
        if (NO_ZONE.has(method)) {
          context.report({ node, messageId: "zoneless", data: { call: method } });
          return;
        }
        const formatsTime =
          DATE_ONLY.has(method) ||
          (method === "toLocaleString" && (readsAsTime(callee.object) || namesTimeFields(node.arguments[1])));
        if (formatsTime && !carriesZone(node.arguments[1])) {
          context.report({ node, messageId: "zoneless", data: { call: method } });
        }
      },
      MemberExpression(node: TSESTree.MemberExpression) {
        if (nameOf(node) !== "timeZone") return;
        const object = withoutTypeWrappers(node.object);
        if (object?.type === "CallExpression" && nameOf(object.callee) === "resolvedOptions") {
          context.report({ node, messageId: "browserZone" });
        }
      },
    };
  },
});

/** A `new Date(…)`, or a reference whose last name reads as a time. */
function readsAsTime(node: TSESTree.Node): boolean {
  const value = withoutTypeWrappers(node);
  if (value?.type === "NewExpression") return nameOf(value.callee) === "Date";
  const name = nameOf(value);
  return name !== undefined && (TIME_NAME.test(name) || CAMEL_AT.test(name));
}

/** Options that are an object literal with date or time fields. */
function namesTimeFields(node: TSESTree.Node | undefined): boolean {
  const value = withoutTypeWrappers(node);
  return value?.type === "ObjectExpression" && value.properties.some((property) => TIME_FIELDS.has(keyOf(property) ?? ""));
}

/** Options that name a `timeZone`, or may (a spread, or options built elsewhere). */
function carriesZone(node: TSESTree.Node | undefined): boolean {
  const value = withoutTypeWrappers(node);
  if (value === undefined) return false;
  if (value.type !== "ObjectExpression") return true;
  const facts = objectFacts(value);
  return facts.hasSpread || facts.get("timeZone") !== undefined;
}
