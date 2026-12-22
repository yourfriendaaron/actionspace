/**
 * `no-unverified-jwt`: never read a token you have not verified (`SEC-02`). A
 * decode "just to read the subject" yields attacker-chosen claims and an audit
 * row naming a forged subject (`SEC-15`). A named import of `decode` from a
 * token library is the same read, whatever local name it is given.
 *
 * `no-unverified-jwt-renamed` reads the same decoders, under an id of its own
 * (`WF-19a`), where the import gives them another local name: a decoder
 * imported `as`, the default of `jwt-decode`, and `decode` on a default or
 * namespace import of a token library. Bindings an import makes, and no alias
 * made after it. `jose` has no `decode` of a token: its base64url module does.
 *
 * Not caught: a verifier checking the wrong thing, a decode in an innocently
 * named helper, a `decode` imported from a module that is not a token library
 * (`TextDecoder#decode` included), a variable callee, a decode more than one
 * assignment from its parse. `decodeProtectedHeader` is allowed: verifiers
 * use it to select a key.
 */

import { ASTUtils, type TSESTree } from "@typescript-eslint/utils";
import { createRule } from "../create-rule.js";
import { childrenOf, memberOf, nameOf } from "../ast.js";
import { namesPackage } from "../app-code.js";
import { TOKEN_LIBRARIES } from "./no-identity-sdk-outside-kernel.js";
import { cite } from "../../cite.js";

type Options = [{ decoders: string[]; objects: string[] }];
type MessageIds = "decodeWithoutVerify" | "handRolledDecode";

/** Which spelling a rule reads: the names a decoder is known by, or the local name an import gives it. */
type Scope = "named" | "renamed";

const unverifiedJwt = (name: string, scope: Scope, description: string) => createRule<Options, MessageIds>({
  name,
  meta: {
    type: "problem",
    docs: {
      description,
      enforces: ["SEC-02"],
    },
    messages: {
      decodeWithoutVerify:
        `'{{name}}' reads a token without verifying it. Every claim in an unverified token is attacker-chosen: ${cite("SEC-02")}.`,
      handRolledDecode:
        `This decodes a token payload by hand. Use the one verifier for this token system: ${cite("SEC-02")}.`,
    },
    schema: [
      {
        type: "object",
        properties: {
          decoders: { type: "array", items: { type: "string" } },
          objects: { type: "array", items: { type: "string" } },
        },
        additionalProperties: false,
      },
    ],
  },
  defaultOptions: [
    {
      decoders: ["decodeJwt", "jwtDecode", "decodeToken"],
      objects: ["jwt", "jose", "jsonwebtoken", "jwtLib"],
    },
  ],
  create(context, [options]) {
    const calleeName = (node: TSESTree.CallExpression): string | undefined => {
      const callee = node.callee;
      if (callee.type === "Identifier") {
        return options.decoders.includes(callee.name) ? callee.name : undefined;
      }
      if (callee.type !== "MemberExpression") return undefined;
      const property = memberOf(callee);
      if (property === undefined) return undefined;
      const object = nameOf(callee.object);
      const full = object === undefined ? property : `${object}.${property}`;
      if (options.decoders.includes(property)) return full;
      if (object !== undefined && options.objects.includes(object) && property === "decode") {
        return full;
      }
      return undefined;
    };

    const isBase64Decode = (node: TSESTree.CallExpression): boolean => {
      const callee = node.callee;
      if (callee.type === "Identifier" && callee.name === "atob") return true;
      const isBufferFrom =
        callee.type === "MemberExpression" &&
        callee.object.type === "Identifier" &&
        callee.object.name === "Buffer" &&
        callee.property.type === "Identifier" &&
        callee.property.name === "from";
      if (!isBufferFrom) return false;
      return node.arguments.some(
        (argument) =>
          argument.type === "Literal" &&
          typeof argument.value === "string" &&
          argument.value.toLowerCase().startsWith("base64"),
      );
    };

    const containsBase64Decode = (node: TSESTree.Node | null | undefined): boolean => {
      if (node == null || typeof node.type !== "string") return false;
      if (node.type === "CallExpression" && isBase64Decode(node)) return true;
      return childrenOf(node, context.sourceCode.visitorKeys).some(containsBase64Decode);
    };

    /** Variables, not names, one assignment deep. */
    const decoded = new Set<unknown>();

    const isJsonParse = (node: TSESTree.CallExpression): boolean => {
      const callee = node.callee;
      return (
        callee.type === "MemberExpression" &&
        callee.object.type === "Identifier" &&
        callee.object.name === "JSON" &&
        callee.property.type === "Identifier" &&
        callee.property.name === "parse"
      );
    };

    const variableOf = (node: TSESTree.Identifier): unknown => {
      let scope: ReturnType<typeof context.sourceCode.getScope> | null =
        context.sourceCode.getScope(node);
      while (scope !== null) {
        const found = scope.variables.find((variable) => variable.name === node.name);
        if (found !== undefined) return found;
        scope = scope.upper;
      }
      return undefined;
    };

    const isHandRolled = (node: TSESTree.CallExpression): boolean => {
      if (!isJsonParse(node)) return false;
      const argument = node.arguments[0];
      if (argument === undefined) return false;
      if (containsBase64Decode(argument)) return true;
      return argument.type === "Identifier" && decoded.has(variableOf(argument));
    };

    if (scope === "renamed") {
      const report = (node: TSESTree.Node, name: string): void =>
        context.report({ node, messageId: "decodeWithoutVerify", data: { name } });
      return {
        ImportDeclaration(node: TSESTree.ImportDeclaration) {
          if (node.importKind === "type" || !namesPackage(TOKEN_LIBRARIES, node.source.value)) return;
          for (const specifier of node.specifiers) {
            const local = specifier.local.name;
            if (options.decoders.includes(local)) continue;
            if (specifier.type === "ImportNamespaceSpecifier") continue;
            if (specifier.type === "ImportSpecifier" && specifier.importKind === "type") continue;
            const imported =
              specifier.type === "ImportDefaultSpecifier" ? "default"
              : specifier.imported.type === "Identifier" ? specifier.imported.name
              : specifier.imported.value;
            if (options.decoders.includes(imported) || (imported === "default" && node.source.value === "jwt-decode")) report(specifier, local);
          }
        },
        CallExpression(node: TSESTree.CallExpression) {
          if (memberOf(node.callee) !== "decode" || node.callee.type !== "MemberExpression") return;
          const object = node.callee.object;
          if (object.type !== "Identifier" || options.objects.includes(object.name)) return;
          const def = ASTUtils.findVariable(context.sourceCode.getScope(object), object.name)?.defs[0];
          if (def?.type !== "ImportBinding" || def.parent.type !== "ImportDeclaration") return;
          const whole =
            def.node.type === "ImportDefaultSpecifier" ||
            def.node.type === "ImportNamespaceSpecifier" ||
            (def.node.type === "ImportSpecifier" && def.node.imported.type === "Identifier" && def.node.imported.name === "default");
          const source = def.parent.source.value;
          if (whole && namesPackage(TOKEN_LIBRARIES, source) && !namesPackage(["jose"], source)) report(node, `${object.name}.decode`);
        },
      };
    }

    return {
      ImportDeclaration(node: TSESTree.ImportDeclaration) {
        if (node.importKind === "type") return;
        if (!namesPackage(TOKEN_LIBRARIES, node.source.value)) return;
        for (const specifier of node.specifiers) {
          if (specifier.type !== "ImportSpecifier" || specifier.importKind === "type") continue;
          const name = specifier.imported.type === "Identifier" ? specifier.imported.name : specifier.imported.value;
          if (name === "decode") context.report({ node: specifier, messageId: "decodeWithoutVerify", data: { name } });
        }
      },
      VariableDeclarator(node: TSESTree.VariableDeclarator) {
        if (!containsBase64Decode(node.init)) return;
        for (const variable of context.sourceCode.getDeclaredVariables(node)) {
          decoded.add(variable);
        }
      },
      CallExpression(node: TSESTree.CallExpression) {
        const name = calleeName(node);
        if (name !== undefined) {
          context.report({ node, messageId: "decodeWithoutVerify", data: { name } });
          return;
        }
        if (isHandRolled(node)) context.report({ node, messageId: "handRolledDecode" });
      },
    };
  },
});

export default unverifiedJwt("no-unverified-jwt", "named", "No JWT decode path that skips verification.");

export const renamedUnverifiedJwt = unverifiedJwt(
  "no-unverified-jwt-renamed",
  "renamed",
  "No JWT decode that skips verification under a local name its import gives it.",
);
