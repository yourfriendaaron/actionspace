/**
 * `no-sql-interpolation`: parameterize, always (`SEC-06`, `ARCH-06`). A tagged
 * builder template (`sql`…`) is the safe form, so the rule reads position, not
 * text. A "safe" value is not exempt: it is one refactor from a request.
 *
 * An argument is refused when it is a template with a hole the identifier
 * helpers did not fill, a `+` with a part that is neither a string literal,
 * such a template nor a validated value (`'select ' + table`,
 * `prefix + suffix`), or a `concat` or `join` call (`table.concat(column)`,
 * `['select', table].join(' ')`). A call on a built string (`` `…${x}`.trim() ``)
 * and `String(`…${x}`)` are that string, and are refused with it. A cast,
 * `satisfies` or non-null assertion is read as the value it wraps. A `+` of literals alone builds a literal.
 *
 * PostgreSQL cannot parameterize an identifier, so a value returned by a
 * validated-identifier helper is admitted, called in place or held in a
 * `const` it initialised (`ARCH-06`): a template's `${}` and a part of a `+`
 * alike, so DDL split across lines reads as one statement. The helpers are
 * matched by callee name, a bare call or a method (`client.escapeIdentifier(name)`):
 * `assertIdentifier` and `assertTableName` validate, and node-postgres'
 * `escapeIdentifier` quotes.
 *
 * A parameter of a function the file does not export is admitted when every
 * call of that function in the file passes an admitted value in its place:
 * a name validated in `provisionKernelDatabase` and handed to `provision()`
 * reads as validated inside `provision()`. A function referenced anywhere
 * but as a direct call (handed on, exported, assigned) has callers the rule
 * cannot see, so its parameters are not admitted.
 *
 * Under `trustedPaths` (default `**\/test/live/**`) every `${}` counts as
 * validated: a live test creates its own roles and databases from names and
 * passwords it generated, which DDL cannot take as parameters. Its `concat`,
 * `join` and opt-out tags (`sql.raw`) are still read.
 *
 * `no-sql-interpolation-nested` is the same reading, under an id of its own
 * (`WF-19a`), of a query one step inside the argument: the `text` of a `query`
 * config object, and each branch of a conditional or a logical expression.
 *
 * Not caught: queries built into a variable first, a query assembled by a
 * helper call passed as the argument (`db.query(build(input))`), and variable
 * callees.
 */

import { ASTUtils, type TSESTree } from "@typescript-eslint/utils";
import { createRule } from "../create-rule.js";
import { nameOf, objectFacts, textOf, withoutTypeWrappers } from "../ast.js";
import { matchesFile } from "../layout.js";
import { cite } from "../../cite.js";

type Options = [{ calls: string[]; unsafe: string[]; identifiers: string[]; trustedPaths: string[] }];
type MessageIds = "interpolatedSql";

/** Which position a rule reads: the argument itself, or a query one step inside it. */
type Scope = "argument" | "nested";

const sqlInterpolation = (name: string, scope: Scope, description: string) => createRule<Options, MessageIds>({
  name,
  meta: {
    type: "problem",
    docs: {
      description,
      enforces: ["SEC-06", "ARCH-06"],
    },
    messages: {
      interpolatedSql:
        `'{{name}}' receives an interpolated string. Parameterize a value and validate an identifier: ${cite("SEC-06")}, ${cite("ARCH-06")}.`,
    },
    schema: [
      {
        type: "object",
        properties: {
          calls: { type: "array", items: { type: "string" } },
          unsafe: { type: "array", items: { type: "string" } },
          identifiers: { type: "array", items: { type: "string" } },
          trustedPaths: { type: "array", items: { type: "string" } },
        },
        additionalProperties: false,
      },
    ],
  },
  defaultOptions: [
    {
      calls: ["query", "execute", "executeRaw", "queryRaw", "$queryRawUnsafe", "$executeRawUnsafe"],
      unsafe: ["raw", "unsafe"],
      identifiers: ["assertIdentifier", "assertTableName", "escapeIdentifier"],
      trustedPaths: ["**/test/live/**"],
    },
  ],
  create(context, [options]) {
    const trusted = matchesFile(context, options.trustedPaths);
    const helperCall = (node: TSESTree.Node | null): boolean => {
      if (node?.type !== "CallExpression") return false;
      const callee = withoutTypeWrappers(node.callee);
      const name = callee?.type === "Identifier" ? callee.name : callee?.type === "MemberExpression" ? nameOf(callee) : undefined;
      return name !== undefined && options.identifiers.includes(name);
    };

    /** Parameters being traced, so a recursive function does not loop. */
    const tracing = new Set<TSESTree.Node>();

    /**
     * A parameter whose every caller passes an admitted value: the function is
     * a declaration or a `const` arrow or function the file does not export,
     * and each reference to its name is a direct call.
     */
    const validatedParameter = (fn: TSESTree.Node, parameter: TSESTree.Node): boolean => {
      if (fn.type !== "FunctionDeclaration" && fn.type !== "ArrowFunctionExpression" && fn.type !== "FunctionExpression") return false;
      const index = fn.params.indexOf(parameter as TSESTree.Parameter);
      if (index === -1 || tracing.has(parameter)) return false;
      let id: TSESTree.Identifier | undefined;
      if (fn.type === "FunctionDeclaration") id = fn.id ?? undefined;
      else if (fn.parent.type === "VariableDeclarator" && fn.parent.id.type === "Identifier" && fn.parent.parent.kind === "const") id = fn.parent.id;
      if (id === undefined) return false;
      const holder = fn.type === "FunctionDeclaration" ? fn : fn.parent.parent;
      if (holder === undefined || holder.parent?.type === "ExportNamedDeclaration" || holder.parent?.type === "ExportDefaultDeclaration") return false;
      const variable = ASTUtils.findVariable(context.sourceCode.getScope(id), id.name);
      if (variable === null) return false;
      const uses = variable.references.filter((reference) => reference.identifier !== id);
      if (uses.length === 0) return false;
      tracing.add(parameter);
      try {
        return uses.every((reference) => {
          const call = reference.identifier.parent;
          if (call?.type !== "CallExpression" || call.callee !== reference.identifier) return false;
          const argument = call.arguments[index];
          return argument !== undefined && argument.type !== "SpreadElement" && admitted(argument);
        });
      } finally {
        tracing.delete(parameter);
      }
    };

    /** A helper call, a name whose nearest binding is a `const` initialised by one, or a parameter every caller validates. */
    const validated = (node: TSESTree.Expression): boolean => {
      const value = withoutTypeWrappers(node);
      if (value?.type === "CallExpression" && helperCall(value)) return true;
      if (value?.type !== "Identifier") return false;
      for (
        let scope: ReturnType<typeof context.sourceCode.getScope> | null =
          context.sourceCode.getScope(value);
        scope !== null;
        scope = scope.upper
      ) {
        const variable = scope.set.get(value.name);
        if (variable === undefined) continue;
        const [def] = variable.defs;
        if (variable.defs.length === 1 && def?.type === "Parameter" && def.name.parent === def.node) {
          return validatedParameter(def.node, def.name);
        }
        return (
          variable.defs.length === 1 &&
          def?.type === "Variable" &&
          def.parent.kind === "const" &&
          def.node.id.type === "Identifier" &&
          helperCall(def.node.init)
        );
      }
      return false;
    };

    /** A string literal, a template whose every hole is validated, a validated value, or a `+` of them. */
    const admitted = (node: TSESTree.Node): boolean => {
      const value = withoutTypeWrappers(node);
      if (value === undefined) return false;
      if (textOf(value) !== undefined) return true;
      if (value.type === "TemplateLiteral") return trusted || value.expressions.every(validated);
      if (value.type === "BinaryExpression" && value.operator === "+") {
        return admitted(value.left) && admitted(value.right);
      }
      return validated(value as TSESTree.Expression);
    };

    /** A template or a `+` that is not admitted: the two forms that build a string. */
    const built = (node: TSESTree.Node | undefined): node is TSESTree.TemplateLiteral | TSESTree.BinaryExpression =>
      node !== undefined &&
      (node.type === "TemplateLiteral" || (node.type === "BinaryExpression" && node.operator === "+"));

    const interpolated = (node: TSESTree.Node): boolean => {
      const value = withoutTypeWrappers(node);
      if (value === undefined) return false;
      if (built(value)) {
        return !admitted(value);
      }
      // Inside a query call, global `String.raw` is the query itself, so its
      // two spellings are read like any other interpolated string.
      if (value.type === "TaggedTemplateExpression" && isStringGlobal(value.tag)) {
        return interpolated(value.quasi);
      }
      if (value.type === "CallExpression") {
        if (isStringGlobal(value.callee)) {
          return value.arguments.slice(1).some((argument) => !admitted(argument));
        }
        const callee = withoutTypeWrappers(value.callee);
        // A method on a built string is that string: `` `…${x}`.trim() ``, and
        // so is a chain of them: `` `…${x}`.trim().toUpperCase() ``.
        if (callee?.type === "MemberExpression") {
          const receiver = withoutTypeWrappers(callee.object);
          if (built(receiver)) return !admitted(receiver);
          if (
            (receiver?.type === "CallExpression" || receiver?.type === "TaggedTemplateExpression") &&
            interpolated(receiver)
          ) {
            return true;
          }
        }
        // `String(`…${x}`)` builds the same string, and so does `String()` of a chain on one.
        if (callee?.type === "Identifier" && callee.name === "String") {
          return value.arguments.some((argument) => interpolated(argument));
        }
        const name = callee === undefined ? undefined : nameOf(callee);
        return name === "concat" || name === "join";
      }
      return false;
    };

    /** Global `String.raw` reaches no database; a local `String` shadow is still reported. */
    const isStringGlobal = (node: TSESTree.Node): boolean => {
      if (node.type !== "MemberExpression") return false;
      if (node.object.type !== "Identifier" || node.object.name !== "String") return false;
      for (
        let scope: ReturnType<typeof context.sourceCode.getScope> | null =
          context.sourceCode.getScope(node);
        scope !== null;
        scope = scope.upper
      ) {
        // A predefined global has no defs, so it does not read as its own shadow.
        const shadow = scope.variables.find((variable) => variable.name === "String");
        if (shadow !== undefined && shadow.defs.length > 0) return false;
      }
      return true;
    };

    /** The queries inside an argument: node-postgres' config `text`, and the branches of a choice. */
    const nestedIn = (node: TSESTree.Node | undefined, name: string): TSESTree.Node[] => {
      const value = withoutTypeWrappers(node);
      const branches =
        value?.type === "ConditionalExpression" ? [value.consequent, value.alternate]
        : value?.type === "LogicalExpression" ? [value.left, value.right]
        : value?.type === "ObjectExpression" && name === "query" ? [objectFacts(value).get("text")?.value]
        : [];
      return branches.flatMap((branch) => (branch === undefined ? [] : [branch, ...nestedIn(branch, name)]));
    };

    return {
      CallExpression(node: TSESTree.CallExpression) {
        if (isStringGlobal(node.callee)) return;
        const name = nameOf(node.callee);
        if (name === undefined) return;
        if (!options.calls.includes(name) && !options.unsafe.includes(name)) return;
        const read = scope === "argument" ? node.arguments : node.arguments.flatMap((argument) => nestedIn(argument, name));
        for (const query of read) {
          if (!interpolated(query)) continue;
          context.report({ node: query, messageId: "interpolatedSql", data: { name } });
        }
      },
      TaggedTemplateExpression(node: TSESTree.TaggedTemplateExpression) {
        if (scope === "nested" || isStringGlobal(node.tag)) return;
        const name = nameOf(node.tag);
        if (name === undefined || !options.unsafe.includes(name)) return;
        if (node.quasi.expressions.length === 0) return;
        context.report({ node, messageId: "interpolatedSql", data: { name } });
      },
    };
  },
});

export default sqlInterpolation("no-sql-interpolation", "argument", "No interpolated or concatenated string reaches a raw-SQL call.");

export const nestedSqlInterpolation = sqlInterpolation(
  "no-sql-interpolation-nested",
  "nested",
  "No interpolated string reaches a raw-SQL call inside a query config or a branch of a choice.",
);
