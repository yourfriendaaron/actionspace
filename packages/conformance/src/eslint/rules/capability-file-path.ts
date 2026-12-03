/**
 * `capability-file-path` (`CAP-04`): a capability is declared in
 * `src/capabilities/<domain>/<resource>.ts`. `no-cross-domain-import` and
 * `no-cross-domain-dependency` read the domain from that path, so a
 * declaration anywhere else is in no domain either of them can see.
 *
 * `define` reaches a file through the capability runtime: by name, off the
 * whole module, or as a member of a carrier (the runtime's `registry`, its
 * `Registry` class, an instance of it). Reported outside the capability path:
 * - a value import of `define` under any local name;
 * - `define` read off the module or a carrier, by member, computed member or
 *   destructuring, a rest element included;
 * - a call named `define` whose argument is an object literal with a
 *   `required_scope`, whatever it was imported from.
 * Reported in every file, because each hands `define` to a file this rule
 * would pass: a re-export of `define`, a carrier or the whole module from
 * the runtime, and an export, named or default, of a local name or value
 * that stands for one of them (`export { define }`,
 * `export const declare = define`, `export const registry = new Registry()`,
 * `export default runtime`). An app-level registry is therefore refused: a
 * capability file takes `define` from the runtime itself.
 * Under the capability path, a `<domain>` directory named for a surface is
 * reported: capabilities are never grouped by surface.
 *
 * Tests are outside the rule. The runtime's own source reaches `define`
 * through relative paths and is matched only by the descriptor-shaped call.
 *
 * Not caught: a dynamic `import()` or `require` of the runtime; a carrier
 * passed as an argument or returned from a function; a function a capability
 * file exports that calls `define` on a descriptor it is handed; a registry
 * imported from a local module and handed a descriptor that is not a
 * literal; a runtime re-exported by a package the `packages` option does not
 * name.
 */

import type { TSESLint, TSESTree } from "@typescript-eslint/utils";
import { createRule } from "../create-rule.js";
import { classifyFile, located, matchesFile } from "../layout.js";
import { calleeOf, keyOf, memberOf } from "../ast.js";
import { posixPath } from "../paths.js";
import { cite } from "../../cite.js";

type Options = [{ capabilities: string[]; packages: string[]; tests?: string[]; surfaces: string[] }];
type MessageIds = "defineOutsideCapabilities" | "defineReexported" | "groupedBySurface";

/** The exports of the runtime that carry `define` as a member. */
const CARRIERS = ["registry", "Registry"];

export default createRule<Options, MessageIds>({
  name: "capability-file-path",
  meta: {
    type: "problem",
    docs: {
      description: "define() is reached only from src/capabilities/<domain>/<resource>.ts, and no <domain> directory is named for a surface.",
      enforces: ["CAP-04"],
    },
    messages: {
      defineOutsideCapabilities:
        `'{{name}}' declares a capability from a file outside src/capabilities/<domain>/. Declare it in src/capabilities/<domain>/<resource>.ts, one directory per domain, in a one-domain app too: ${cite("CAP-04")}.`,
      defineReexported:
        `'{{name}}' is re-exported, which hands define() to files outside src/capabilities/<domain>/. Import it from the capability runtime in the capability file itself: ${cite("CAP-04")}.`,
      groupedBySurface:
        `This capability file sits under '{{directory}}', a surface, where its domain directory belongs. Capabilities are grouped by domain and never by surface: ${cite("CAP-04")}.`,
    },
    schema: [
      {
        type: "object",
        properties: {
          capabilities: { type: "array", items: { type: "string" } },
          packages: { type: "array", items: { type: "string" } },
          tests: { type: "array", items: { type: "string" } },
          surfaces: { type: "array", items: { type: "string" } },
        },
        additionalProperties: false,
      },
    ],
  },
  defaultOptions: [
    {
      capabilities: ["**/src/capabilities/*/*"],
      packages: ["@yourfriendaaron/capability"],
      surfaces: ["rest", "mcp", "ui", "cli", "job", "jobs", "surfaces"],
    },
  ],
  create(context, [options]) {
    if (located(context, options.tests, classifyFile(context).isTest)) return {};
    const inside = matchesFile(context, options.capabilities);
    const directory = /\/src\/capabilities\/([^/]+)\/[^/]+$/.exec(posixPath(context.filename))?.[1];
    const runtime = (source: unknown): boolean => typeof source === "string" && options.packages.includes(source);
    const named = (id: TSESTree.Identifier | TSESTree.StringLiteral): string => (id.type === "Identifier" ? id.name : id.value);
    const report = (node: TSESTree.Node, name: string): void => {
      if (!inside) context.report({ node, messageId: "defineOutsideCapabilities", data: { name } });
      else if (directory !== undefined && options.surfaces.includes(directory)) {
        context.report({ node, messageId: "groupedBySurface", data: { directory: `src/capabilities/${directory}/` } });
      }
    };

    /** What a name stands for: the whole runtime, one of its carriers, or neither. */
    const standsFor = (node: TSESTree.Node, depth = 0): "runtime" | "carrier" | "define" | undefined => {
      if (depth > 4) return undefined;
      if (node.type === "NewExpression" || node.type === "AwaitExpression") {
        return standsFor(node.type === "NewExpression" ? node.callee : node.argument, depth + 1);
      }
      if (node.type === "MemberExpression") {
        const owner = standsFor(node.object, depth + 1);
        const property = memberOf(node);
        if (owner === undefined || owner === "define" || property === undefined) return undefined;
        if (property === "define") return "define";
        return owner === "runtime" && CARRIERS.includes(property) ? "carrier" : undefined;
      }
      if (node.type !== "Identifier") return undefined;
      let scope: TSESLint.Scope.Scope | null = context.sourceCode.getScope(node);
      let variable: TSESLint.Scope.Variable | undefined;
      for (; scope !== null && variable === undefined; scope = scope.upper) variable = scope.set.get(node.name);
      const definition = variable?.defs[0];
      if (definition?.type === "ImportBinding") {
        const declaration = definition.parent;
        if (declaration.type !== "ImportDeclaration" || declaration.importKind === "type" || !runtime(declaration.source.value)) return undefined;
        const specifier = definition.node;
        if (specifier.type !== "ImportSpecifier") return "runtime";
        if (specifier.importKind === "type") return undefined;
        if (named(specifier.imported) === "define") return "define";
        return CARRIERS.includes(named(specifier.imported)) ? "carrier" : undefined;
      }
      if (definition?.type === "Variable" && definition.node.id.type === "Identifier" && definition.node.init) {
        return standsFor(definition.node.init, depth + 1);
      }
      return undefined;
    };

    return {
      ImportDeclaration(node: TSESTree.ImportDeclaration) {
        if (node.importKind === "type" || !runtime(node.source.value)) return;
        for (const specifier of node.specifiers) {
          if (specifier.type !== "ImportSpecifier" || specifier.importKind === "type") continue;
          if (named(specifier.imported) === "define") report(specifier, specifier.local.name);
        }
      },
      ExportNamedDeclaration(node: TSESTree.ExportNamedDeclaration) {
        if (node.exportKind === "type" || node.source === null || !runtime(node.source.value)) return;
        for (const specifier of node.specifiers) {
          if (specifier.exportKind !== "type" && (named(specifier.local) === "define" || CARRIERS.includes(named(specifier.local)))) {
            context.report({ node: specifier, messageId: "defineReexported", data: { name: named(specifier.exported) } });
          }
        }
      },
      "ExportNamedDeclaration:not([source])"(node: TSESTree.ExportNamedDeclaration) {
        if (node.exportKind === "type") return;
        for (const specifier of node.specifiers) {
          if (specifier.exportKind !== "type" && specifier.local.type === "Identifier" && standsFor(specifier.local) !== undefined) {
            context.report({ node: specifier, messageId: "defineReexported", data: { name: named(specifier.exported) } });
          }
        }
        if (node.declaration?.type !== "VariableDeclaration") return;
        for (const declarator of node.declaration.declarations) {
          if (declarator.init !== null && standsFor(declarator.init) !== undefined) {
            context.report({ node: declarator, messageId: "defineReexported", data: { name: context.sourceCode.getText(declarator.id) } });
          }
        }
      },
      ExportDefaultDeclaration(node: TSESTree.ExportDefaultDeclaration) {
        if (standsFor(node.declaration) !== undefined) context.report({ node, messageId: "defineReexported", data: { name: "default" } });
      },
      CallExpression(node: TSESTree.CallExpression) {
        // A descriptor by its shape, whatever `define` was imported from; one the runtime's own import brought is reported there.
        const callee = node.callee;
        const name = calleeOf(node);
        const first = node.arguments[0];
        if (name !== "define" || first?.type !== "ObjectExpression" || standsFor(callee) !== undefined) return;
        const scoped = first.properties.some((property) => property.type === "Property" && keyOf(property) === "required_scope");
        if (scoped) report(node, context.sourceCode.getText(callee));
      },
      ExportAllDeclaration(node: TSESTree.ExportAllDeclaration) {
        if (node.exportKind !== "type" && runtime(node.source.value)) {
          context.report({ node, messageId: "defineReexported", data: { name: `* from ${node.source.value}` } });
        }
      },
      MemberExpression(node: TSESTree.MemberExpression) {
        if (standsFor(node) === "define") {
          report(node, context.sourceCode.getText(node));
        }
      },
      VariableDeclarator(node: TSESTree.VariableDeclarator) {
        if (node.id.type !== "ObjectPattern" || node.init === null || standsFor(node.init) === undefined) return;
        for (const property of node.id.properties) {
          if (property.type === "RestElement") report(property, context.sourceCode.getText(property));
          else if (property.key.type === "Identifier" && !property.computed && property.key.name === "define") report(property, "define");
          else if (property.key.type === "Literal" && property.key.value === "define") report(property, "define");
        }
      },
    };
  },
});
