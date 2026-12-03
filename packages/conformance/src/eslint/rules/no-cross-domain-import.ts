/**
 * `no-cross-domain-import`: one domain reaches another only by invoking its
 * capability (`ARCH-02`, `CAP-02`), so `capabilities/` is allowed. Connectors
 * are private because their tokens live in one domain's schema (`CONN-02`).
 *
 * Not caught: files directly under a layer, and aliases or shared modules;
 * `no-cross-domain-dependency` in `@yourfriendaaron/conformance/boundaries` catches those.
 */

import { createRule } from "../create-rule.js";
import { importVisitor } from "../imports.js";
import { type Classified, type Layer, classifyFile, classifyPath } from "../layout.js";
import { posixPath, resolveImport } from "../paths.js";
import { cite } from "../../cite.js";

type Options = [];
type MessageIds = "crossDomainImport";

/** `ARCH-02`. */
const PRIVATE_LAYERS: readonly Layer[] = ["domain", "db", "connector"];
const DOMAIN_SCOPED: readonly Layer[] = ["capability", ...PRIVATE_LAYERS];

interface Home {
  app: string;
  domain: string;
}

function locate(where: Classified, layers: readonly Layer[]): Home | undefined {
  if (where.app === undefined || where.domain === undefined || where.layer === undefined || !layers.includes(where.layer)) return undefined;
  return { app: where.app, domain: where.domain };
}

export default createRule<Options, MessageIds>({
  name: "no-cross-domain-import",
  meta: {
    type: "problem",
    docs: {
      description: "A domain never imports another domain's domain, schema, or connector code.",
      enforces: ["ARCH-02", "CAP-02", "CONN-02"],
    },
    messages: {
      crossDomainImport:
        `'{{source}}' reaches into the {{other}} domain. Below the surfaces every arrow is drawn inside one domain, and one domain reaches another only by invoking that domain's capability, which is the one path carrying the authorization gate and the audit row: ${cite("ARCH-02")}, ${cite("CAP-02")}.`,
    },
    schema: [],
  },
  defaultOptions: [],
  create(context) {
    const home = locate(classifyFile(context), DOMAIN_SCOPED);
    if (home === undefined) return {};

    return importVisitor(({ source, node }) => {
      const resolved = source.startsWith(".")
        ? resolveImport(context.filename, source)
        : posixPath(source);
      // Trailing separator so the domain directory itself matches too.
      const target = locate(classifyPath(context, `${resolved}/`), PRIVATE_LAYERS);
      if (target === undefined) return;
      if (target.app !== home.app || target.domain === home.domain) return;
      context.report({ node, messageId: "crossDomainImport", data: { source, other: target.domain } });
    });
  },
});
