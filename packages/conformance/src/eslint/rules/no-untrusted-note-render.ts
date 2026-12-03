/**
 * `no-untrusted-note-render` (`DSN-27`): the `SEC-08a` wrapper and the
 * untrusted-content note are written for the model, so a person shown them
 * reads markup and a warning meant for a machine. In an app's `ui/` and the
 * design system's `src/`, this reports:
 *
 * - a string, template or regular expression holding the wrapper's marker,
 *   `source="external"` (what `wrapExternal` of `@yourfriendaaron/capability`
 *   writes on every wrapper): a screen that matches it builds or strips the
 *   wrapper by hand;
 * - an import of `wrapExternal` or `resealExternal`, which write the
 *   wrapper for the model;
 * - a JSX child or attribute that reads `untrusted_content_note` (or
 *   `untrustedContentNote`), the model-facing note, or a field the `notes`
 *   option names.
 *
 * The fix is `ExternalText`, which strips the wrapper to plain text, and
 * `AgentProse` for an agent's reply. The module that holds both
 * (`src/agent-text.tsx`) is the sanctioned path and is exempt, and so is
 * `ExternalText`'s own story, whose samples are the wrapped strings a
 * capability returns: it shows the component stripping them, and importing
 * `wrapExternal` to build them would itself be a finding.
 *
 * Not caught: wrapped text rendered through a field of another name, a
 * marker assembled at run time, the note passed on through a spread.
 */

import type { TSESTree } from "@typescript-eslint/utils";
import { fragmentsOf, nameOf } from "../ast.js";
import { createRule } from "../create-rule.js";
import { UI_OPTION_PROPERTIES, type UiOptions, inUi } from "../ui-scope.js";
import { cite } from "../../cite.js";

type Options = [UiOptions & { notes?: string[] }];
type MessageIds = "wrapperMarker" | "wrapperWriter" | "noteRendered";

const SANCTIONED = ["**/design-system/src/agent-text.tsx", "**/design-system/src/stories/ExternalText.stories.tsx"];
/** The attribute `wrapExternal` writes first on every wrapper (`packages/capability/src/external.ts`). */
const MARKER = /source\s*=\s*\\?["']external\\?["']/;
const WRITERS = new Set(["wrapExternal", "resealExternal"]);
const NOTES = ["untrusted_content_note", "untrustedContentNote"];

export default createRule<Options, MessageIds>({
  name: "no-untrusted-note-render",
  meta: {
    type: "problem",
    docs: {
      description: "Browser code shows external text through ExternalText and agent prose through AgentProse, never the wrapper or the model's note.",
      enforces: ["DSN-27"],
    },
    messages: {
      wrapperMarker:
        `This matches the SEC-08a wrapper's marker (source="external"), so the screen builds or strips the wrapper by hand. Render external text through ExternalText, which strips it to plain text: ${cite("DSN-27")}.`,
      wrapperWriter:
        `'{{name}}' writes the SEC-08a wrapper for the model; a person never sees it. Render external text through ExternalText: ${cite("DSN-27")}.`,
      noteRendered:
        `'{{name}}' is the note written for the model, not the person. Render the text through ExternalText (or AgentProse for an agent's reply) and leave the note out: ${cite("DSN-27")}.`,
    },
    schema: [
      {
        type: "object",
        properties: { ...UI_OPTION_PROPERTIES, notes: { type: "array", items: { type: "string" } } },
        additionalProperties: false,
      },
    ],
  },
  defaultOptions: [{}],
  create(context, [options]) {
    if (!inUi(context, options, SANCTIONED)) return {};
    const notes = new Set(options.notes ?? NOTES);

    const marker = (node: TSESTree.Node, text: string | undefined): void => {
      if (text !== undefined && MARKER.test(text)) context.report({ node, messageId: "wrapperMarker" });
    };

    /** Whether `node` sits in a JSX child or attribute value. */
    const rendered = (node: TSESTree.Node): boolean =>
      context.sourceCode.getAncestors(node).some((ancestor) => ancestor.type === "JSXExpressionContainer");

    const note = (node: TSESTree.Node, name: string | undefined): void => {
      if (name !== undefined && notes.has(name) && rendered(node)) context.report({ node, messageId: "noteRendered", data: { name } });
    };

    return {
      Literal(node: TSESTree.Literal) {
        if (typeof node.value === "string") marker(node, node.value);
        else if ("regex" in node && node.regex !== undefined) marker(node, node.regex.pattern);
      },
      TemplateLiteral(node: TSESTree.TemplateLiteral) {
        marker(node, fragmentsOf(node));
      },
      ImportDeclaration(node: TSESTree.ImportDeclaration) {
        for (const specifier of node.specifiers) {
          if (specifier.type !== "ImportSpecifier") continue;
          const name = specifier.imported.type === "Identifier" ? specifier.imported.name : specifier.imported.value;
          if (WRITERS.has(name)) context.report({ node: specifier, messageId: "wrapperWriter", data: { name } });
        }
      },
      MemberExpression(node: TSESTree.MemberExpression) {
        note(node, nameOf(node));
      },
      Identifier(node: TSESTree.Identifier) {
        if (node.parent.type === "MemberExpression" && node.parent.property === node) return;
        if (node.parent.type === "JSXExpressionContainer") note(node, node.name);
      },
    };
  },
});
