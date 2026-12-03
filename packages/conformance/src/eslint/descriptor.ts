/**
 * Reads the object literal passed to `define()`. A descriptor built from a
 * spread, helper or distant variable is covered by the registry snapshot (`CAP-14`).
 */

import type { TSESTree } from "@typescript-eslint/utils";
import { calleeOf } from "./ast.js";

export function descriptorOf(
  node: TSESTree.CallExpression,
  defineNames: readonly string[],
): TSESTree.ObjectExpression | undefined {
  const name = calleeOf(node);
  if (name === undefined || !defineNames.includes(name)) return undefined;
  const first = node.arguments[0];
  return first?.type === "ObjectExpression" ? first : undefined;
}
