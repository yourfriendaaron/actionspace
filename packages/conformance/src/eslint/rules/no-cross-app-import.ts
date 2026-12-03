/**
 * `no-cross-app-import` (`ARCH-15`): apps deploy independently, so a source
 * import ships one app's change in another's release and bypasses the
 * kernel-token HTTP path (`SEC-13`).
 */

import { createRule } from "../create-rule.js";
import { importVisitor } from "../imports.js";
import { classifyFile, classifyPath } from "../layout.js";
import { posixPath, resolveImport } from "../paths.js";
import { cite } from "../../cite.js";

type Options = [];
type MessageIds = "crossAppImport";

export default createRule<Options, MessageIds>({
  name: "no-cross-app-import",
  meta: {
    type: "problem",
    docs: {
      description: "An app never imports source from a sibling app.",
      enforces: ["ARCH-15"],
    },
    messages: {
      crossAppImport:
        `'{{source}}' reaches into {{other}}. Cross-app code goes through packages/ and cross-app data goes over HTTP: ${cite("ARCH-15")}.`,
    },
    schema: [],
  },
  defaultOptions: [],
  create(context) {
    const home = classifyFile(context).app;
    if (home === undefined) return {};

    return importVisitor(({ source, node }) => {
      const resolved = source.startsWith(".")
        ? resolveImport(context.filename, source)
        : posixPath(source);
      const other = classifyPath(context, `${resolved}/`).app;
      if (other === undefined || other === home) return;
      context.report({ node, messageId: "crossAppImport", data: { source, other: `the ${other} app` } });
    });
  },
});
