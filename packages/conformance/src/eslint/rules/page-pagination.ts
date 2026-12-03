/**
 * `page-pagination` (`API-10`): lists page the way Carbon's `Pagination` does.
 * Cursor/offset names are banned only in a paged capability's input (an
 * `items` output, `listOutput(...)`, or a cursor output); elsewhere a `limit`
 * is an ordinary field.
 *
 * Two other list forms are admitted. The continuation form: a descriptor
 * declaring `continuation: { reason }` with a reason from the closed set
 * (`append_only`, `vendor_cursor`) takes `cursor` and `page_size` and returns
 * `items`, `page_size` and `next`; a cursor or `next` on a list that declares
 * no reason is still a finding. The bounded-set form: an output of `items`
 * alone, no paging field, whose array declares `.max(n)` with `n` a number
 * at or below the largest page size; it takes no paging input.
 *
 * The app's search pages by rank and returns `more` in place of
 * `total_items`. That shape is admitted in the one descriptor the search
 * builder registers (`searchDefine`) and refused under `define`, where a list
 * that drops `total_items` or adds `more` is still a finding.
 *
 * Not caught: schemas assembled elsewhere, nested objects, paging params under
 * other names, a bound held in a variable (`.max(LIMIT)` is not read, so that
 * list owes the page fields). `listInput`/`listOutput`,
 * `continuationInput`/`continuationOutput` and `searchInput`/`searchOutput`
 * are trusted by name.
 */

import type { TSESLint, TSESTree } from "@typescript-eslint/utils";
import { createRule } from "../create-rule.js";
import { objectFacts, calleeOf, childrenOf, textOf } from "../ast.js";
import { descriptorOf } from "../descriptor.js";
import { cite } from "../../cite.js";

/** `test/page-sizes.test.ts` pins this to the runtime's and the design system's `PAGE_SIZES`. */
export const PAGE_SIZES: readonly number[] = [10, 20, 30, 40, 50];

type Options = [
  {
    define: string[];
    pageSizes: number[];
    listInput: string[];
    listOutput: string[];
    continuationInput: string[];
    continuationOutput: string[];
    continuationReasons: string[];
    pageSizeNames: string[];
    searchDefine: string[];
    searchInput: string[];
    searchOutput: string[];
  },
];
type MessageIds =
  | "cursorParam"
  | "missingPaging"
  | "missingResponseField"
  | "openPageSize"
  | "listMore"
  | "undeclaredContinuation"
  | "continuationReason"
  | "continuationField"
  | "continuationShape"
  | "boundedTooLarge"
  | "searchShape"
  | "searchPaging"
  | "searchField"
  | "searchTotal";

const INPUT_BANNED = ["cursor", "offset", "skip", "limit"];
const OUTPUT_BANNED = ["cursor", "next_cursor"];
const RESPONSE_FIELDS = ["page", "page_size", "total_items"];
/** The continuation form's own fields; its input keeps every other banned name banned. */
const CONTINUATION_INPUT_BANNED = ["offset", "skip", "limit"];
const CONTINUATION_RESPONSE_FIELDS = ["items", "page_size", "next"];
/** Any of these on an `items` output makes it a paged list, not a bounded set. */
const PAGING_FIELDS = ["page", "page_size", "total_items", "more", "next", ...OUTPUT_BANNED];
const SEARCH_RESPONSE_FIELDS = ["items", "page", "page_size", "more"];
const OBJECT_CONSTRUCTORS = new Set(["object", "strictObject", "looseObject"]);

function shapeOf(node: TSESTree.Node): TSESTree.ObjectExpression | undefined {
  if (node.type !== "CallExpression" || node.callee.type !== "MemberExpression") return undefined;
  const name = calleeOf(node);
  if (name === undefined || !OBJECT_CONSTRUCTORS.has(name)) return undefined;
  const first = node.arguments[0];
  return first?.type === "ObjectExpression" ? first : undefined;
}

/** The `n` of a `.max(n)` anywhere along `z.array(...).max(n)...`; `null` where a `.max` holds no number literal. */
function arrayMax(node: TSESTree.Node): number | null | undefined {
  let found: number | null | undefined;
  let current = node;
  while (current.type === "CallExpression" && current.callee.type === "MemberExpression") {
    if (calleeOf(current) === "max") {
      const arg = current.arguments[0];
      found = arg?.type === "Literal" && typeof arg.value === "number" ? arg.value : (found ?? null);
    }
    if (current.callee.object.type !== "CallExpression") break;
    current = current.callee.object;
  }
  return calleeOf(current) === "array" ? found : undefined;
}

/** `z.literal(...)` in `z.literal(...).default(10)`. */
function chainRoot(node: TSESTree.Node): TSESTree.Node {
  let current = node;
  while (
    current.type === "CallExpression" &&
    current.callee.type === "MemberExpression" &&
    current.callee.object.type === "CallExpression"
  ) {
    current = current.callee.object;
  }
  return current;
}

function numbersIn(node: TSESTree.Node, visitorKeys: TSESLint.SourceCode.VisitorKeys, out: number[] = []): number[] {
  if (node.type === "Literal" && typeof node.value === "number") out.push(node.value);
  for (const child of childrenOf(node, visitorKeys)) numbersIn(child, visitorKeys, out);
  return out;
}

export default createRule<Options, MessageIds>({
  name: "page-pagination",
  meta: {
    type: "problem",
    docs: {
      description:
        "A list capability takes page and page_size from the closed page sizes and returns items, page, page_size and total_items, continues by cursor under a declared reason, or returns a bounded set; the app's search returns more in place of total_items.",
      enforces: ["API-10"],
    },
    messages: {
      cursorParam:
        `'{{field}}' is cursor or offset paging. Lists take page and page_size and return total_items, or declare continuation: { reason } and take cursor: ${cite("API-10")}.`,
      undeclaredContinuation:
        `'{{field}}' continues a list by cursor, which a descriptor declares: continuation: { reason: "append_only" | "vendor_cursor" }. Otherwise the list takes page and page_size: ${cite("API-10")}.`,
      continuationReason:
        `continuation.reason is a string from the closed set ({{reasons}}): ${cite("API-10")}.`,
      continuationField:
        `A continuation list's output carries '{{field}}'. Use continuationOutput(item): ${cite("API-10")}.`,
      continuationShape:
        `This descriptor declares continuation, so the list takes cursor and page_size and returns items, page_size and next. Use continuationInput(...) and continuationOutput(item): ${cite("API-10")}.`,
      boundedTooLarge:
        `A bounded set declares at most the largest page size ({{largest}}) items, and this one declares {{max}}; page it instead: ${cite("API-10")}.`,
      missingPaging:
        `A list's input declares page and page_size. Use listInput(...): ${cite("API-10")}.`,
      missingResponseField:
        `A list's output carries '{{field}}'. Use listOutput(item): ${cite("API-10")}.`,
      openPageSize:
        `page_size is a closed set of literals within {{sizes}}, e.g. z.literal(PAGE_SIZES): ${cite("API-10")}.`,
      listMore:
        `'more' is search's field. A list returns total_items. Use listOutput(item): ${cite("API-10")}.`,
      searchShape:
        `'{{builder}}' builds the shape of the app's one search, which defineSearch() defines. A list uses listInput(...) and listOutput(item): ${cite("API-10")}.`,
      searchPaging:
        `Search's input declares page and page_size. Use searchInput(...): ${cite("API-10")}.`,
      searchField:
        `Search's output carries '{{field}}'. Use searchOutput(...): ${cite("API-10")}.`,
      searchTotal:
        `Search returns no exact total: 'total_items' is a list's field. Use searchOutput(...): ${cite("API-10")}.`,
    },
    schema: [
      {
        type: "object",
        properties: {
          define: { type: "array", items: { type: "string" } },
          pageSizes: { type: "array", items: { type: "number" } },
          listInput: { type: "array", items: { type: "string" } },
          listOutput: { type: "array", items: { type: "string" } },
          continuationInput: { type: "array", items: { type: "string" } },
          continuationOutput: { type: "array", items: { type: "string" } },
          continuationReasons: { type: "array", items: { type: "string" } },
          pageSizeNames: { type: "array", items: { type: "string" } },
          searchDefine: { type: "array", items: { type: "string" } },
          searchInput: { type: "array", items: { type: "string" } },
          searchOutput: { type: "array", items: { type: "string" } },
        },
        additionalProperties: false,
      },
    ],
  },
  defaultOptions: [
    {
      define: ["define", "defineCapability"],
      pageSizes: [...PAGE_SIZES],
      listInput: ["listInput"],
      listOutput: ["listOutput"],
      continuationInput: ["continuationInput"],
      continuationOutput: ["continuationOutput"],
      continuationReasons: ["append_only", "vendor_cursor"],
      pageSizeNames: ["PAGE_SIZES"],
      searchDefine: ["defineSearchCapability"],
      searchInput: ["searchInput"],
      searchOutput: ["searchOutput"],
    },
  ],
  create(context, [options]) {
    const isCall = (node: TSESTree.Node, names: readonly string[]): boolean => {
      const name = calleeOf(node);
      return name !== undefined && names.includes(name);
    };

    const pageSizeIsClosed = (value: TSESTree.Node): boolean => {
      const root = chainRoot(value);
      const name = calleeOf(root);
      if (root.type !== "CallExpression" || (name !== "literal" && name !== "union")) return false;
      const arg = root.arguments[0];
      if (arg?.type === "Identifier") return options.pageSizeNames.includes(arg.name);
      const numbers = numbersIn(value, context.sourceCode.visitorKeys);
      return numbers.length > 0 && numbers.every((n) => options.pageSizes.includes(n));
    };

    const reportBanned = (shape: TSESTree.ObjectExpression, banned: readonly string[]): void => {
      for (const field of banned) {
        const property = objectFacts(shape).get(field);
        if (property !== undefined) context.report({ node: property, messageId: "cursorParam", data: { field } });
      }
    };

    const reportOpenPageSize = (shape: TSESTree.ObjectExpression): void => {
      const pageSize = objectFacts(shape).get("page_size");
      if (pageSize !== undefined && !pageSizeIsClosed(pageSize.value)) {
        context.report({ node: pageSize, messageId: "openPageSize", data: { sizes: options.pageSizes.join(", ") } });
      }
    };

    /** The one descriptor the search builder registers: `more`, and never `total_items`. */
    const checkSearch = (descriptor: TSESTree.ObjectExpression): void => {
      const input = objectFacts(descriptor).get("input");
      const output = objectFacts(descriptor).get("output");
      const inputShape = input === undefined ? undefined : shapeOf(input.value);
      const outputShape = output === undefined ? undefined : shapeOf(output.value);
      if (input === undefined) {
        context.report({ node: descriptor, messageId: "searchPaging" });
      } else if (inputShape !== undefined) {
        reportBanned(inputShape, INPUT_BANNED);
        reportOpenPageSize(inputShape);
        if (objectFacts(inputShape).get("page") === undefined || objectFacts(inputShape).get("page_size") === undefined) {
          context.report({ node: input, messageId: "searchPaging" });
        }
      } else if (input.value.type === "CallExpression" && !isCall(input.value, options.searchInput)) {
        context.report({ node: input, messageId: "searchPaging" });
      }
      if (output === undefined) {
        context.report({ node: descriptor, messageId: "searchField", data: { field: "items" } });
      } else if (outputShape !== undefined) {
        reportBanned(outputShape, OUTPUT_BANNED);
        for (const field of SEARCH_RESPONSE_FIELDS) {
          if (objectFacts(outputShape).get(field) === undefined) {
            context.report({ node: output, messageId: "searchField", data: { field } });
          }
        }
        const total = objectFacts(outputShape).get("total_items");
        if (total !== undefined) context.report({ node: total, messageId: "searchTotal" });
      } else if (output.value.type === "CallExpression" && !isCall(output.value, options.searchOutput)) {
        // A list's builder, or any other, is not search's shape.
        context.report({ node: output, messageId: "searchField", data: { field: "more" } });
      }
    };

    /** A descriptor declaring `continuation`: a reason from the closed set, `cursor` in, `next` out. */
    const checkContinuation = (
      continuation: TSESTree.Property,
      input: TSESTree.Property | undefined,
      output: TSESTree.Property | undefined,
      inputShape: TSESTree.ObjectExpression | undefined,
      outputShape: TSESTree.ObjectExpression | undefined,
    ): void => {
      const declared = continuation.value.type === "ObjectExpression" ? objectFacts(continuation.value).get("reason") : undefined;
      const reason = declared === undefined ? undefined : textOf(declared.value);
      if (reason === undefined || !options.continuationReasons.includes(reason)) {
        context.report({ node: declared ?? continuation, messageId: "continuationReason", data: { reasons: options.continuationReasons.join(", ") } });
      }

      if (input === undefined) {
        context.report({ node: continuation, messageId: "continuationShape" });
      } else if (inputShape !== undefined) {
        reportBanned(inputShape, CONTINUATION_INPUT_BANNED);
        reportOpenPageSize(inputShape);
        if (objectFacts(inputShape).get("page_size") === undefined) context.report({ node: input, messageId: "continuationShape" });
      } else if (input.value.type === "CallExpression" && !isCall(input.value, options.continuationInput)) {
        context.report({ node: input, messageId: "continuationShape" });
      }

      if (output === undefined) {
        context.report({ node: continuation, messageId: "continuationShape" });
      } else if (outputShape !== undefined) {
        reportBanned(outputShape, OUTPUT_BANNED);
        for (const field of CONTINUATION_RESPONSE_FIELDS) {
          if (objectFacts(outputShape).get(field) === undefined) {
            context.report({ node: output, messageId: "continuationField", data: { field } });
          }
        }
      } else if (output.value.type === "CallExpression" && !isCall(output.value, options.continuationOutput)) {
        context.report({ node: output, messageId: "continuationShape" });
      }
    };

    return {
      CallExpression(node: TSESTree.CallExpression) {
        const search = descriptorOf(node, options.searchDefine);
        if (search !== undefined) {
          checkSearch(search);
          return;
        }
        const descriptor = descriptorOf(node, options.define);
        if (descriptor === undefined) return;
        const input = objectFacts(descriptor).get("input");
        const output = objectFacts(descriptor).get("output");
        const inputShape = input === undefined ? undefined : shapeOf(input.value);
        const outputShape = output === undefined ? undefined : shapeOf(output.value);

        // Search's builders belong to the one descriptor `defineSearch()` registers.
        for (const [property, builders] of [[input, options.searchInput], [output, options.searchOutput]] as const) {
          if (property !== undefined && isCall(property.value, builders)) {
            context.report({ node: property, messageId: "searchShape", data: { builder: calleeOf(property.value) ?? "" } });
          }
        }

        const continuation = objectFacts(descriptor).get("continuation");
        if (continuation !== undefined) {
          checkContinuation(continuation, input, output, inputShape, outputShape);
          return;
        }

        const isList =
          (output !== undefined && isCall(output.value, options.listOutput)) ||
          (outputShape !== undefined && objectFacts(outputShape).get("items") !== undefined);
        const cursorPaged =
          outputShape !== undefined && OUTPUT_BANNED.some((field) => objectFacts(outputShape).get(field) !== undefined);

        // The continuation builders, or `next`, without the declaration.
        for (const [property, builders] of [[input, options.continuationInput], [output, options.continuationOutput]] as const) {
          if (property !== undefined && isCall(property.value, builders)) {
            context.report({ node: property, messageId: "undeclaredContinuation", data: { field: calleeOf(property.value) ?? "" } });
          }
        }
        if (isList && outputShape !== undefined) {
          const next = objectFacts(outputShape).get("next");
          if (next !== undefined) context.report({ node: next, messageId: "undeclaredContinuation", data: { field: "next" } });
        }

        if (inputShape !== undefined) {
          if (isList || cursorPaged) reportBanned(inputShape, INPUT_BANNED);
          reportOpenPageSize(inputShape);
        }
        if (outputShape !== undefined) reportBanned(outputShape, OUTPUT_BANNED);
        if (!isList) return;

        // The bounded-set form: `items` alone, its array bounded at or below the largest page size.
        if (outputShape !== undefined && !objectFacts(outputShape).hasSpread) {
          const facts = objectFacts(outputShape);
          const items = facts.get("items");
          const max = items === undefined ? undefined : arrayMax(items.value);
          if (items !== undefined && typeof max === "number" && PAGING_FIELDS.every((field) => facts.get(field) === undefined)) {
            const largest = Math.max(...options.pageSizes);
            if (max > largest) {
              context.report({ node: items, messageId: "boundedTooLarge", data: { largest: String(largest), max: String(max) } });
            }
            return;
          }
        }

        if (outputShape !== undefined) {
          for (const field of RESPONSE_FIELDS) {
            if (objectFacts(outputShape).get(field) === undefined) {
              context.report({ node: output ?? descriptor, messageId: "missingResponseField", data: { field } });
            }
          }
          const more = objectFacts(outputShape).get("more");
          if (more !== undefined) context.report({ node: more, messageId: "listMore" });
        }
        if (input === undefined) {
          context.report({ node: descriptor, messageId: "missingPaging" });
        } else if (inputShape !== undefined) {
          if (objectFacts(inputShape).get("page") === undefined || objectFacts(inputShape).get("page_size") === undefined) {
            context.report({ node: input, messageId: "missingPaging" });
          }
        } else if (input.value.type === "CallExpression" && !isCall(input.value, options.listInput)) {
          // A bare identifier is a schema defined elsewhere and is not read.
          context.report({ node: input, messageId: "missingPaging" });
        }
      },
    };
  },
});
