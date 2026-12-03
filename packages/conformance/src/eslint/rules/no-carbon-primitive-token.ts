/**
 * `no-carbon-primitive-token` (`DSN-01`): screens name the semantic layer, never
 * the palette. A primitive and its semantic token can agree in one theme and
 * split in another.
 *
 * Not caught: Sass/CSS, runtime-built names, primitives outside `ui` (a theme
 * may name them). Anchored to `--cds-<family>`, so `--cds-support-error` passes.
 */

import type { TSESTree } from "@typescript-eslint/utils";
import { createRule } from "../create-rule.js";
import { classifyFile, located, matchesFile } from "../layout.js";
import { cite } from "../../cite.js";

type Options = [{ ui?: string[]; allow: string[] }];
type MessageIds = "primitiveToken" | "primitiveImport";

const FAMILIES = [
  "black",
  "blue",
  "cool-gray",
  "cyan",
  "gray",
  "green",
  "magenta",
  "orange",
  "purple",
  "red",
  "teal",
  "warm-gray",
  "white",
  "yellow",
] as const;

/** `cool-gray`/`warm-gray` precede `gray` so the reported family is right. */
const ORDERED = [...FAMILIES].sort((a, b) => b.length - a.length);

const PRIMITIVE = new RegExp(`--cds-(${ORDERED.join("|")})(-\\d{1,3})?(?![a-z0-9-])`, "i");

const PRIMITIVE_PACKAGES = ["@carbon/colors"];

export default createRule<Options, MessageIds>({
  name: "no-carbon-primitive-token",
  meta: {
    type: "problem",
    docs: {
      description:
        "No Carbon primitive token named from a screen; screens name the semantic layer.",
      enforces: ["DSN-01"],
    },
    messages: {
      primitiveToken:
        `'{{value}}' is a Carbon primitive. A screen names the semantic layer — '--cds-layer-01', '--cds-text-secondary', '--cds-border-subtle-01' — which is what survives a theme or a palette change: ${cite("DSN-01")}.`,
      primitiveImport:
        `'{{source}}' is Carbon's palette. A screen that imports it is naming a primitive under its JavaScript name. Use the semantic tokens Carbon's components already apply: ${cite("DSN-01")}.`,
    },
    schema: [
      {
        type: "object",
        properties: {
          ui: { type: "array", items: { type: "string" } },
          allow: { type: "array", items: { type: "string" } },
        },
        additionalProperties: false,
      },
    ],
  },
  defaultOptions: [{ allow: [] }],
  create(context, [options]) {
    if (!located(context, options.ui, classifyFile(context).layer === "ui")) return {};
    if (options.allow.length > 0 && matchesFile(context, options.allow)) return {};

    const checkText = (node: TSESTree.Node, value: string): void => {
      const found = PRIMITIVE.exec(value);
      if (found === null) return;
      context.report({ node, messageId: "primitiveToken", data: { value: found[0] } });
    };

    return {
      Literal(node: TSESTree.Literal) {
        if (typeof node.value !== "string") return;
        checkText(node, node.value);
      },
      TemplateElement(node: TSESTree.TemplateElement) {
        checkText(node, node.value.raw);
      },
      ImportDeclaration(node: TSESTree.ImportDeclaration) {
        const source = node.source.value;
        if (typeof source !== "string") return;
        if (!PRIMITIVE_PACKAGES.includes(source)) return;
        context.report({ node, messageId: "primitiveImport", data: { source } });
      },
    };
  },
});
