/**
 * `require-noindex`: every app, every environment (`SEC-16`). Page metadata
 * only; the `X-Robots-Tag` header comes from
 * `packages/capability/src/surfaces/security-headers.ts` (`SEC-17`).
 *
 * A noindex counts from a `robots` property and from a
 * `<meta name="robots" content="...">` element.
 *
 * Not caught: an index directive in a meta element, a robots object with no `index` key (it states nothing; the
 * root-layout check still applies), a noindex written outside a robots-shaped
 * property (a header, a comment, an unrelated string), a directive from an
 * imported constant (a false positive), whether the metadata renders,
 * strings outside a robots-shaped property.
 */

import type { TSESTree } from "@typescript-eslint/utils";
import { createRule } from "../create-rule.js";
import { textOf, withoutTypeWrappers } from "../ast.js";
import { matchesFile } from "../layout.js";
import { cite } from "../../cite.js";

type Options = [{ layouts: string[] }];
type MessageIds = "missingNoindex" | "indexable";

/** A robots content value, not prose. */
const ROBOTS_DIRECTIVE =
  /^\s*(index|all)(\s*,\s*(index|all|follow|nofollow|noarchive|nosnippet))*\s*$/i;

export default createRule<Options, MessageIds>({
  name: "require-noindex",
  meta: {
    type: "problem",
    docs: {
      description: "A root layout declares noindex, and no robots directive says index.",
      enforces: ["SEC-16"],
    },
    messages: {
      missingNoindex:
        `This is a root layout and it never declares noindex. Every app is noindex in every environment, production included: ${cite("SEC-16")}.`,
      indexable:
        `'{{value}}' asks to be indexed. Every app is noindex in every environment: ${cite("SEC-16")}.`,
    },
    schema: [
      {
        type: "object",
        properties: { layouts: { type: "array", items: { type: "string" } } },
        additionalProperties: false,
      },
    ],
  },
  defaultOptions: [
    { layouts: ["**/app/layout.tsx", "**/src/app/layout.tsx", "**/ui/**/layout.tsx"] },
  ],
  create(context, [options]) {
    const isLayout = matchesFile(context, options.layouts);

    const siblingNamesRobots = (node: TSESTree.Property): boolean => {
      const parent = node.parent;
      if (parent?.type !== "ObjectExpression") return false;
      return parent.properties.some((property) => {
        if (property.type !== "Property") return false;
        const key = property.key.type === "Identifier" ? property.key.name : undefined;
        if (key !== "name" && key !== "property") return false;
        return (
          property.value.type === "Literal" &&
          typeof property.value.value === "string" &&
          property.value.value.toLowerCase() === "robots"
        );
      });
    };

    /** Read by `Program:exit`, which runs after every `Property`. */
    let declaresNoindex = false;

    /** Not on a nested `googleBot`: that constrains one crawler, not the page. */
    const declaresIndexFalse = (object: TSESTree.ObjectExpression): boolean =>
      object.properties.some((property) => {
        if (property.type !== "Property" || property.computed) return false;
        const name =
          property.key.type === "Identifier" ? property.key.name
          : property.key.type === "Literal" && typeof property.key.value === "string" ?
            property.key.value
          : undefined;
        return (
          name === "index" && property.value.type === "Literal" && property.value.value === false
        );
      });

    const indexTrueIn = (object: TSESTree.ObjectExpression): TSESTree.Property[] => {
      const found: TSESTree.Property[] = [];
      for (const property of object.properties) {
        if (property.type !== "Property" || property.computed) continue;
        const name =
          property.key.type === "Identifier" ? property.key.name
          : property.key.type === "Literal" && typeof property.key.value === "string"
            ? property.key.value
            : undefined;
        if (name === "index") {
          if (property.value.type === "Literal" && property.value.value === true) {
            found.push(property);
          }
          continue;
        }
        if (name === "googleBot" && property.value.type === "ObjectExpression") {
          found.push(...indexTrueIn(property.value));
        }
      }
      return found;
    };

    return {
      // Only a robots-shaped context: a bare "index" is usually a sort key or a path.
      Property(node: TSESTree.Property) {
        const key =
          node.key.type === "Identifier" ? node.key.name
          : node.key.type === "Literal" && typeof node.key.value === "string" ? node.key.value
          : undefined;
        if (key !== "robots" && key !== "content") return;
        if (key === "content" && !siblingNamesRobots(node)) return;

        const written = withoutTypeWrappers(node.value);
        if (written?.type === "ObjectExpression") {
          if (declaresIndexFalse(written)) declaresNoindex = true;
          for (const found of indexTrueIn(written)) {
            context.report({
              node: found,
              messageId: "indexable",
              data: { value: context.sourceCode.getText(found) },
            });
          }
          return;
        }

        if (written?.type !== "Literal" || typeof written.value !== "string") return;
        const value = written.value;
        if (/noindex/i.test(value)) {
          declaresNoindex = true;
          return;
        }
        if (!ROBOTS_DIRECTIVE.test(value)) return;
        context.report({ node: node.value, messageId: "indexable", data: { value } });
      },
      JSXOpeningElement(node: TSESTree.JSXOpeningElement) {
        if (node.name.type !== "JSXIdentifier" || node.name.name !== "meta") return;
        const attribute = (name: string): string | undefined => {
          for (const given of node.attributes) {
            if (given.type !== "JSXAttribute" || given.name.name !== name) continue;
            return textOf(given.value?.type === "JSXExpressionContainer" ? given.value.expression : given.value);
          }
          return undefined;
        };
        if (attribute("name")?.toLowerCase() === "robots" && /\bnoindex\b/i.test(attribute("content") ?? "")) declaresNoindex = true;
      },
      "Program:exit"(node: TSESTree.Program) {
        if (!isLayout) return;
        if (declaresNoindex) return;
        context.report({ node, messageId: "missingNoindex" });
      },
    };
  },
});
