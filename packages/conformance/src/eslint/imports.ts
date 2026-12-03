/** Includes `export … from` (barrel laundering); a runtime-built module name is not seen. */

import type { TSESTree } from "@typescript-eslint/utils";

export interface ImportSite {
  source: string;
  node: TSESTree.Node;
  /** Cannot carry a value across the boundary. */
  typeOnly: boolean;
}

type Visit = (site: ImportSite) => void;

export function importVisitor(visit: Visit): Record<string, (node: never) => void> {
  const literal = (node: TSESTree.Node | null | undefined): string | undefined =>
    node?.type === "Literal" && typeof node.value === "string" ? node.value : undefined;

  return {
    ImportDeclaration(node: TSESTree.ImportDeclaration) {
      const source = literal(node.source);
      if (source !== undefined) {
        visit({ source, node, typeOnly: node.importKind === "type" });
      }
    },
    ExportNamedDeclaration(node: TSESTree.ExportNamedDeclaration) {
      const source = literal(node.source);
      if (source !== undefined) {
        visit({ source, node, typeOnly: node.exportKind === "type" });
      }
    },
    ExportAllDeclaration(node: TSESTree.ExportAllDeclaration) {
      const source = literal(node.source);
      if (source !== undefined) {
        visit({ source, node, typeOnly: node.exportKind === "type" });
      }
    },
    ImportExpression(node: TSESTree.ImportExpression) {
      const source = literal(node.source);
      if (source !== undefined) visit({ source, node, typeOnly: false });
    },
    CallExpression(node: TSESTree.CallExpression) {
      if (node.callee.type !== "Identifier" || node.callee.name !== "require") return;
      const source = literal(node.arguments[0]);
      if (source !== undefined) visit({ source, node, typeOnly: false });
    },
  } as Record<string, (node: never) => void>;
}

/** The names a static import or re-export brings as values; `undefined` when it brings the whole module. */
export function valueNames(node: TSESTree.Node): string[] | undefined {
  const name = (id: TSESTree.Identifier | TSESTree.StringLiteral): string =>
    id.type === "Identifier" ? id.name : id.value;
  if (node.type === "ImportDeclaration") {
    if (node.importKind === "type") return [];
    const names: string[] = [];
    for (const specifier of node.specifiers) {
      if (specifier.type !== "ImportSpecifier") return undefined;
      if (specifier.importKind !== "type") names.push(name(specifier.imported));
    }
    return names;
  }
  if (node.type === "ExportNamedDeclaration") {
    if (node.exportKind === "type") return [];
    return node.specifiers.filter((specifier) => specifier.exportKind !== "type").map((specifier) => name(specifier.local));
  }
  return undefined;
}
