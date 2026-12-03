/**
 * `no-arbitrary-style-value`: tokens, not pixels (`DSN-01`, `DSN-14`).
 * `@carbon/styles` counts as a second styling system: apps reach Carbon through
 * the design system package (`DSN-03`), which (`tokens` option) is exempt. An
 * adopter's own element, built where Carbon ships nothing (`DSN-14`), passes:
 * it styles in `.scss` with `@carbon/react/scss/*` (not read) and reads
 * tokens as `var(--cds-*)`; a hex, a raw length in a `style` object or a
 * `cds--` override in its TSX is still reported.
 * Using a `cds--` utility class is allowed; a `cds--` selector with a
 * declaration block forks the component (`DSN-14`).
 *
 * Not caught: `.css`/`.scss` files, runtime-assembled values, a selector and
 * block split across literals, 4-digit RGBA outside a colour context.
 */

import type { TSESTree } from "@typescript-eslint/utils";
import { createRule } from "../create-rule.js";
import { importVisitor } from "../imports.js";
import { matchesAny } from "../paths.js";
import { classifyFile, located, matchesFile } from "../layout.js";
import { cite } from "../../cite.js";

type Options = [{ ui?: string[]; tokens: string[] }];
type MessageIds =
  | "hexColour"
  | "arbitraryUtility"
  | "rawLength"
  | "secondStylingSystem"
  | "cdsClassOverride";

/** 4 digits only in a colour context, so `href="#feed"` is not a colour. */
const HEX = /(^|[^\w])#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})(?![0-9a-fA-F\w])/;
const HEX_IN_COLOUR = /(^|[^\w])#[0-9a-fA-F]{3,8}(?![0-9a-fA-F\w])/;
const COLOUR_PROPERTY =
  /colou?r|background|border|fill|stroke|shadow|outline|accent|caret|decoration/i;
const ARBITRARY_UTILITY = /(^|\s)-?[a-z][a-z0-9-]*-\[[^\]]+\]/;
const RAW_LENGTH = /^\s*-?\d*\.?\d+(px|rem|em|pt|vh|vw)\s*$/;
const LENGTH_PROPERTIES =
  /^(width|height|top|right|bottom|left|margin|padding|gap|fontSize|lineHeight|borderRadius|letterSpacing)/;

const SECOND_STYLING_SYSTEMS = [
  "tailwindcss",
  "tailwindcss/**",
  "styled-components",
  "styled-components/**",
  "@emotion/**",
  "goober",
  "goober/**",
  "@stitches/**",
  "linaria",
  "linaria/**",
  "twin.macro",
  "vanilla-extract",
  "vanilla-extract/**",
  "@vanilla-extract/**",
  "@carbon/styles",
  "@carbon/styles/**",
];

/** A selector plus a declaration block: an override, not a use. */
const CDS_CLASS_OVERRIDE =
  /(?:\.cds--[\w-]*|\[class\*=\s*["']?cds--["']?\])[^{}]*\{[^{}]*:[^{}]*\}/;

export default createRule<Options, MessageIds>({
  name: "no-arbitrary-style-value",
  meta: {
    type: "problem",
    docs: {
      description:
        "No inline style value, second styling system, or local override of Carbon's classes.",
      enforces: ["DSN-01", "DSN-14"],
    },
    messages: {
      hexColour:
        `'{{value}}' is a colour invented inline. Use a Carbon colour token; one Carbon lacks is recorded in a deviations list: ${cite("DSN-01")}.`,
      arbitraryUtility:
        `'{{value}}' is the arbitrary-value escape hatch. Use a scale step: ${cite("DSN-01")}.`,
      rawLength:
        `'{{value}}' is off the spacing and type scale. Use a token: ${cite("DSN-01")}.`,
      secondStylingSystem:
        `'{{source}}' is a second styling system. Styling is Carbon's: its components and tokens, and its Sass (@carbon/react/scss/*) in an element's own stylesheet. A JavaScript import of @carbon/styles belongs to the design system package: ${cite("DSN-01")} and ${cite("DSN-14")}.`,
      cdsClassOverride:
        `This writes CSS against Carbon's \`cds--\` namespace. Restyling a Carbon component is the defect ${cite("DSN-14")} names; use its tokens and its own utility classes instead.`,
    },
    schema: [
      {
        type: "object",
        properties: {
          ui: { type: "array", items: { type: "string" } },
          tokens: { type: "array", items: { type: "string" } },
        },
        additionalProperties: false,
      },
    ],
  },
  defaultOptions: [
    { tokens: ["**/design-system/**", "**/tokens/**", "**/*.tokens.ts"] },
  ],
  create(context, [options]) {
    if (!located(context, options.ui, classifyFile(context).layer === "ui")) return {};
    if (matchesFile(context, options.tokens)) return {};

    const isSecondStylingSystem = (source: string): boolean =>
      matchesAny(source, SECOND_STYLING_SYSTEMS);

    const inColourContext = (node: TSESTree.Node): boolean => {
      // `!= null`: `Program.parent` is null, not undefined.
      let current: TSESTree.Node | undefined | null = node.parent;
      while (current != null) {
        if (current.type === "Property" && !current.computed) {
          const key = current.key;
          const name =
            key.type === "Identifier" ? key.name
            : key.type === "Literal" && typeof key.value === "string" ? key.value
            : undefined;
          if (name !== undefined && COLOUR_PROPERTY.test(name)) return true;
        }
        if (
          current.type === "JSXAttribute" &&
          current.name.type === "JSXIdentifier" &&
          COLOUR_PROPERTY.test(current.name.name)
        ) {
          return true;
        }
        current = current.parent;
      }
      return false;
    };

    const checkText = (node: TSESTree.Node, value: string): void => {
      if (CDS_CLASS_OVERRIDE.test(value)) {
        context.report({ node, messageId: "cdsClassOverride", data: { value } });
        return;
      }
      const pattern = inColourContext(node) ? HEX_IN_COLOUR : HEX;
      if (pattern.test(value)) {
        context.report({ node, messageId: "hexColour", data: { value } });
        return;
      }
      if (ARBITRARY_UTILITY.test(value)) {
        context.report({ node, messageId: "arbitraryUtility", data: { value } });
      }
    };

    const inStyleObject = (node: TSESTree.Node): boolean => {
      let current: TSESTree.Node | undefined | null = node.parent;
      while (current != null) {
        if (
          current.type === "JSXAttribute" &&
          current.name.type === "JSXIdentifier" &&
          current.name.name === "style"
        ) {
          return true;
        }
        if (current.type === "Property") {
          const key = current.key;
          if (key.type === "Identifier" && key.name === "style") return true;
        }
        current = current.parent;
      }
      return false;
    };

    return {
      ...importVisitor(({ source, node }) => {
        if (!isSecondStylingSystem(source)) return;
        context.report({ node, messageId: "secondStylingSystem", data: { source } });
      }),
      Literal(node: TSESTree.Literal) {
        if (typeof node.value !== "string") return;
        checkText(node, node.value);
      },
      TemplateElement(node: TSESTree.TemplateElement) {
        checkText(node, node.value.raw);
      },
      Property(node: TSESTree.Property) {
        if (node.key.type !== "Identifier" || !LENGTH_PROPERTIES.test(node.key.name)) return;
        if (!inStyleObject(node)) return;
        const value = node.value;
        if (value.type === "Literal" && typeof value.value === "number" && value.value !== 0) {
          context.report({ node, messageId: "rawLength", data: { value: String(value.value) } });
          return;
        }
        if (value.type === "Literal" && typeof value.value === "string" && RAW_LENGTH.test(value.value)) {
          context.report({ node, messageId: "rawLength", data: { value: value.value } });
        }
      },
    };
  },
});
