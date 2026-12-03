/**
 * `no-multi-algorithm-validator` (`SEC-03`, `JWT-02`): mixing HMAC with an
 * asymmetric family is algorithm confusion (the public key presented as the
 * HMAC secret). Several asymmetric algorithms are one set. Rotation is two keys
 * under one algorithm (`SEC-18`).
 *
 * Not caught: a list built from a variable, spread or config (pin it in a test),
 * and a lone non-`none` `alg`, which is a signing choice.
 */

import type { TSESTree } from "@typescript-eslint/utils";
import { createRule } from "../create-rule.js";
import { withoutTypeWrappers } from "../ast.js";
import { cite } from "../../cite.js";

type Options = [];
type MessageIds = "mixedAlgorithmSets" | "algorithmNone" | "unknownAlgorithm";

const KEYS = new Set(["algorithms", "algs", "allowedAlgorithms"]);

/** Enumerated so an unknown name is reported. */
const FAMILY = new Map<string, "symmetric" | "asymmetric">([
  ["HS256", "symmetric"],
  ["HS384", "symmetric"],
  ["HS512", "symmetric"],
  ["RS256", "asymmetric"],
  ["RS384", "asymmetric"],
  ["RS512", "asymmetric"],
  ["PS256", "asymmetric"],
  ["PS384", "asymmetric"],
  ["PS512", "asymmetric"],
  ["ES256", "asymmetric"],
  ["ES256K", "asymmetric"],
  ["ES384", "asymmetric"],
  ["ES512", "asymmetric"],
  ["EdDSA", "asymmetric"],
  ["Ed25519", "asymmetric"],
  ["Ed448", "asymmetric"],
]);

export default createRule<Options, MessageIds>({
  name: "no-multi-algorithm-validator",
  meta: {
    type: "problem",
    docs: {
      description:
        "A token validator pins one algorithm set, never mixes a symmetric algorithm with an asymmetric one, and never accepts 'none'.",
      enforces: ["SEC-03", "JWT-02"],
    },
    messages: {
      mixedAlgorithmSets:
        `A validator accepting {{symmetric}} beside {{asymmetric}} takes a symmetric signature where an asymmetric one is expected, which is algorithm confusion: ${cite("SEC-03")}.`,
      algorithmNone:
        `'none' turns signature verification off. No validator may accept it: ${cite("SEC-03")}.`,
      unknownAlgorithm:
        `'{{name}}' is not a signature algorithm this rule recognizes, so nothing here can tell which set it belongs to: ${cite("SEC-03")}.`,
    },
    schema: [],
  },
  defaultOptions: [],
  create(context) {
    const literal = (node: TSESTree.Node): string | undefined => {
      const value = withoutTypeWrappers(node);
      return value?.type === "Literal" && typeof value.value === "string" ? value.value : undefined;
    };

    const isNone = (node: TSESTree.Node): boolean => literal(node)?.toLowerCase() === "none";

    return {
      Property(node: TSESTree.Property) {
        const key =
          node.key.type === "Identifier" ? node.key.name
          : node.key.type === "Literal" && typeof node.key.value === "string" ? node.key.value
          : undefined;
        if (key === undefined) return;

        if (key === "alg" && isNone(node.value)) {
          context.report({ node, messageId: "algorithmNone" });
          return;
        }
        const value = withoutTypeWrappers(node.value);
        if (!KEYS.has(key) || value?.type !== "ArrayExpression") return;

        const entries = value.elements.filter((element) => element != null);
        if (entries.some((element) => isNone(element))) {
          context.report({ node, messageId: "algorithmNone" });
          return;
        }

        const families = new Set<"symmetric" | "asymmetric">();
        const byFamily = { symmetric: [] as string[], asymmetric: [] as string[] };
        for (const element of entries) {
          const name = literal(element);
          if (name === undefined) continue;
          const family = FAMILY.get(name);
          if (family === undefined) {
            context.report({ node: element, messageId: "unknownAlgorithm", data: { name } });
            continue;
          }
          families.add(family);
          byFamily[family].push(name);
        }

        // Reported on the property: no single entry is the mistake.
        if (families.size > 1) {
          context.report({
            node,
            messageId: "mixedAlgorithmSets",
            data: {
              symmetric: byFamily.symmetric.join(", "),
              asymmetric: byFamily.asymmetric.join(", "),
            },
          });
        }
      },
    };
  },
});
