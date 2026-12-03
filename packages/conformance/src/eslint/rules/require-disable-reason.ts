/**
 * `require-disable-reason` (`WF-19`): a disable is the reviewed exception to
 * a rule (`contracts/guides/enforcement.md` "Disables"), and one with no
 * reason leaves the reviewer and the next reader to guess why the rule does
 * not apply. Every `eslint-disable`, `eslint-disable-line` and
 * `eslint-disable-next-line` comment carries its reason after `--`, ESLint's
 * description, or in a comment that begins its own line and ends on the line
 * above, the two forms the guide names. A configuration comment
 * (`/* eslint <rule>: "off" *\/`) turns a rule off or changes its options for
 * the file: one naming an `actionspace/` rule is refused with or without a
 * reason, since a pack rule's options belong in `eslint.config`, and any
 * other is a disable that needs its reason. The pull-request guard
 * `checkSuppressions` holds the directives a change adds; this holds every
 * one in the tree, the hook rules' disables in browser code first among them.
 *
 * Not caught: a reason that says nothing (`-- needed`); a disable that names
 * no rule (`/* eslint-disable *\/`) or a configuration comment that turns this
 * rule off, which silence this rule and which `checkSuppressions` refuses on
 * the pull request that adds them.
 */

import type { TSESTree } from "@typescript-eslint/utils";
import { createRule } from "../create-rule.js";
import { cite } from "../../cite.js";
import { isDirectiveText, parseDirective } from "../../eslint-comments.js";

type Options = [];
type MessageIds = "noReason" | "packConfigComment";

export default createRule<Options, MessageIds>({
  name: "require-disable-reason",
  meta: {
    type: "problem",
    docs: {
      description: "Every eslint-disable comment carries a reason after `--`.",
      enforces: ["WF-19"],
    },
    messages: {
      noReason:
        `This {{directive}} carries no reason. Fix what the rule reports; where it truly does not apply, say why after \`--\` (\`// eslint-disable-next-line <rule> -- <reason>\`) or in a comment on the line above: ${cite("WF-19")}.`,
      packConfigComment:
        `This configuration comment changes an actionspace rule for the file. A pack rule's severity and options are set in eslint.config, where the lint-config guard sees them; a single exception is an eslint-disable-next-line with its reason: ${cite("WF-19")}.`,
    },
    schema: [],
  },
  defaultOptions: [],
  create(context) {
    const sourceCode = context.sourceCode;
    return {
      Program() {
        const comments = sourceCode.getAllComments();
        /** A comment that is no directive, says something, begins its own line (or a JSX expression) and ends on `line`. */
        const reasonEndsOn = (line: number): boolean =>
          comments.some(
            (other) =>
              other.loc.end.line === line &&
              !isDirectiveText(other.value) &&
              /\w/.test(other.value) &&
              /^\s*\{?\s*$/.test((sourceCode.lines[other.loc.start.line - 1] ?? "").slice(0, other.loc.start.column)),
          );
        for (const comment of comments) {
          const loc = comment.loc as TSESTree.SourceLocation;
          const directive = parseDirective(comment.value, comment.type === "Block");
          if (directive === undefined) continue;
          if (directive.namesPackRule) {
            context.report({ loc, messageId: "packConfigComment" });
            continue;
          }
          if (directive.described || reasonEndsOn(comment.loc.start.line - 1)) continue;
          const name = directive.kind === "config" ? "eslint configuration comment" : directive.label;
          context.report({ loc, messageId: "noReason", data: { directive: name } });
        }
      },
    };
  },
});
