/**
 * `no-unsanitized-html` (`SEC-07`, `SEC-08`): every `dangerouslySetInnerHTML` is
 * reported whatever its value, since writing it is the decision, as a JSX
 * attribute or as an object key (spread props, `createElement` or `jsx`
 * props). `innerHTML`, `outerHTML` and `srcdoc` (any case, React's `srcDoc`
 * among them), whether assigned, written as a key of any object literal, by
 * `Object.assign` or by `Reflect.set`, `insertAdjacentHTML`, `setHTMLUnsafe`,
 * `Document.parseHTMLUnsafe`,
 * `createContextualFragment`, `parseFromString`, `setAttribute("srcdoc", …)`,
 * `setAttributeNS(…, "srcdoc", …)` and `write` or `writeln` on a member chain
 * ending in `document` (`window.document.write`) take a literal, nothing
 * else. A name is read where it is written or through a `const` bound to a
 * literal; `Object` and `Reflect` through a global object
 * (`globalThis.Reflect`) or a `const` taken from them
 * (`const { assign } = Object`). An `Object.assign` onto anything but a fresh
 * literal is reported for each source the rule cannot read: one that is no
 * object literal, a spread, or a key it cannot name. A vetted sanitizer is a
 * justified disable.
 *
 * Not caught: a sanitizer that does not sanitize, other frameworks'
 * raw-output directives, a key or callee held in a `let` or reached through
 * a function.
 */

import type { TSESLint, TSESTree } from "@typescript-eslint/utils";
import { createRule } from "../create-rule.js";
import { keyOf, textOf, withoutTypeWrappers } from "../ast.js";
import { cite } from "../../cite.js";

type Options = [];
type MessageIds = "rawHtml" | "unreadSource";

/** The global objects `Object` and `Reflect` are reached through. */
const GLOBAL_OBJECTS = new Set(["globalThis", "window", "self"]);

const SINKS = new Set(["innerHTML", "outerHTML", "srcdoc"]);

/** A property sink by name; `srcdoc` read case-insensitively, as its attribute is. */
const isSink = (name: string | undefined): name is string => name !== undefined && (SINKS.has(name) || name.toLowerCase() === "srcdoc");

/** The sinks whose first argument is the markup they parse. */
const FIRST_ARGUMENT_SINKS = new Set(["setHTMLUnsafe", "parseHTMLUnsafe", "createContextualFragment", "parseFromString"]);

/** The argument position of the attribute name a setter takes; its value follows. */
const ATTRIBUTE_SINKS = new Map([
  ["setAttribute", 0],
  ["setAttributeNS", 1],
]);

export default createRule<Options, MessageIds>({
  name: "no-unsanitized-html",
  meta: {
    type: "problem",
    docs: {
      description: "No non-literal value reaches an HTML sink.",
      enforces: ["SEC-07"],
    },
    messages: {
      rawHtml:
        `'{{sink}}' bypasses the framework's escaping. Ingested text is adversarial: ${cite("SEC-07")} and ${cite("SEC-08")}.`,
      unreadSource:
        `'Object.assign' copies a source whose keys this rule cannot read, so an 'innerHTML', 'outerHTML' or 'srcdoc' in it would bypass the framework's escaping unseen. Write each key in an object literal, or assign onto a fresh literal: ${cite("SEC-07")} and ${cite("SEC-08")}.`,
    },
    schema: [],
  },
  defaultOptions: [],
  create(context) {
    /** A string literal or a template with no hole: the markup the file itself shows. */
    const isLiteralish = (node: TSESTree.Node): boolean => {
      const value = withoutTypeWrappers(node);
      return (
        value !== undefined &&
        ((value.type === "Literal" && typeof value.value === "string") ||
          (value.type === "TemplateLiteral" && value.expressions.length === 0))
      );
    };

    /** The one `const` declarator an identifier names, or nothing. */
    const constOf = (node: TSESTree.Identifier): TSESTree.VariableDeclarator | undefined => {
      let variable: TSESLint.Scope.Variable | undefined;
      for (let scope: TSESLint.Scope.Scope | null = context.sourceCode.getScope(node); scope !== null && variable === undefined; scope = scope.upper) {
        variable = scope.set.get(node.name);
      }
      const [definition] = variable?.defs ?? [];
      if (variable?.defs.length !== 1 || definition?.type !== "Variable" || definition.parent.kind !== "const") return undefined;
      return definition.node;
    };

    /** A literal's text, or that of a `const` bound to a literal. */
    const staticText = (node: TSESTree.Node | null | undefined): string | undefined => {
      const value = withoutTypeWrappers(node);
      const text = textOf(value);
      if (text !== undefined || value?.type !== "Identifier") return text;
      const definition = constOf(value);
      return definition?.id.type === "Identifier" ? textOf(withoutTypeWrappers(definition.init)) : undefined;
    };

    /** `json` in `res.json`, `res["json"]` and `res[key]` with `const key = "json"`. */
    const memberName = (node: TSESTree.MemberExpression): string | undefined => {
      const property = withoutTypeWrappers(node.property);
      if (!node.computed) return property?.type === "Identifier" ? property.name : undefined;
      return staticText(property);
    };

    /** `Object` in `Object`, `globalThis.Object` and `window["Object"]`. */
    const globalName = (node: TSESTree.Node | null | undefined): string | undefined => {
      const value = withoutTypeWrappers(node);
      if (value?.type === "Identifier") return value.name;
      if (value?.type !== "MemberExpression") return undefined;
      const on = withoutTypeWrappers(value.object);
      return on?.type === "Identifier" && GLOBAL_OBJECTS.has(on.name) ? memberName(value) : undefined;
    };

    /**
     * The owner and method a callee names: `Reflect.set`, `globalThis.Reflect.set`,
     * and a `const` taken from either (`const { set } = Reflect`, `const set = Reflect.set`).
     */
    const methodOf = (callee: TSESTree.Node): [string | undefined, string | undefined] => {
      if (callee.type === "MemberExpression") return [globalName(callee.object), memberName(callee)];
      if (callee.type !== "Identifier") return [undefined, undefined];
      const definition = constOf(callee);
      if (definition === undefined) return [undefined, undefined];
      const init = withoutTypeWrappers(definition.init);
      const id = definition.id;
      if (id.type === "Identifier") return init?.type === "MemberExpression" ? [globalName(init.object), memberName(init)] : [undefined, undefined];
      if (id.type !== "ObjectPattern") return [undefined, undefined];
      for (const property of id.properties) {
        if (property.type !== "Property") continue;
        const bound = property.value.type === "AssignmentPattern" ? property.value.left : property.value;
        if (bound.type === "Identifier" && bound.name === callee.name) {
          return [globalName(init), property.computed ? staticText(property.key) : keyOf(property)];
        }
      }
      return [undefined, undefined];
    };

    /** A property's key: written, quoted, or computed from a literal or a `const` bound to one. */
    const propertyName = (node: TSESTree.Property): string | undefined => {
      const key = withoutTypeWrappers(node.key);
      if (!node.computed) return key?.type === "Identifier" ? key.name : textOf(key);
      return staticText(key);
    };

    /** `document` itself, or a member chain ending in it (`window.document`). */
    const endsInDocument = (node: TSESTree.Node): boolean => {
      const value = withoutTypeWrappers(node);
      if (value?.type === "Identifier") return value.name === "document";
      return value?.type === "MemberExpression" && memberName(value) === "document";
    };

    const sinkOf = (node: TSESTree.MemberExpression): string | undefined => {
      const name = memberName(node);
      return isSink(name) ? name : undefined;
    };

    return {
      AssignmentExpression(node: TSESTree.AssignmentExpression) {
        const target = withoutTypeWrappers(node.left);
        if (target?.type !== "MemberExpression") return;
        const sink = sinkOf(target);
        if (sink === undefined) return;
        if (isLiteralish(node.right)) return;
        context.report({ node, messageId: "rawHtml", data: { sink } });
      },
      CallExpression(node: TSESTree.CallExpression) {
        const callee = withoutTypeWrappers(node.callee);
        if (callee === undefined) return;
        const [owner, method] = methodOf(callee);
        // `Object.assign(element, { innerHTML })` and `Reflect.set(element, "innerHTML", …)` are the assignment.
        if (owner === "Object" && method === "assign") {
          // A fresh literal is no element, whatever is copied onto it.
          const target = withoutTypeWrappers(node.arguments[0]);
          if (target?.type === "ObjectExpression" || target?.type === "ArrayExpression") return;
          // A sink key in an object literal is reported by the Property visitor; what it cannot name is reported here.
          for (const argument of node.arguments.slice(1)) {
            const object = withoutTypeWrappers(argument);
            if (object?.type !== "ObjectExpression") {
              context.report({ node: argument, messageId: "unreadSource" });
              continue;
            }
            for (const property of object.properties) {
              if (property.type !== "Property" || propertyName(property) === undefined) context.report({ node: property, messageId: "unreadSource" });
            }
          }
          return;
        }
        if (owner === "Reflect" && method === "set") {
          const key = staticText(node.arguments[1]);
          const markup = node.arguments[2];
          if (isSink(key) && markup !== undefined && !isLiteralish(markup)) context.report({ node, messageId: "rawHtml", data: { sink: key } });
          return;
        }
        if (callee.type !== "MemberExpression") return;
        const called = method;
        // `document.write` parses what it writes into the page, however the document is reached.
        if ((called === "write" || called === "writeln") && endsInDocument(callee.object)) {
          const markup = node.arguments[0];
          if (markup !== undefined && !isLiteralish(markup)) {
            context.report({ node, messageId: "rawHtml", data: { sink: called } });
          }
          return;
        }
        if (called !== undefined && FIRST_ARGUMENT_SINKS.has(called)) {
          const markup = node.arguments[0];
          if (markup !== undefined && !isLiteralish(markup)) {
            context.report({ node, messageId: "rawHtml", data: { sink: called } });
          }
          return;
        }
        const attribute = called === undefined ? undefined : ATTRIBUTE_SINKS.get(called);
        if (attribute !== undefined) {
          const name = staticText(node.arguments[attribute]);
          const markup = node.arguments[attribute + 1];
          if (name?.toLowerCase() === "srcdoc" && markup !== undefined && !isLiteralish(markup)) {
            context.report({ node, messageId: "rawHtml", data: { sink: "srcdoc" } });
          }
          return;
        }
        if (called !== "insertAdjacentHTML") return;
        const markup = node.arguments[1];
        if (markup === undefined || isLiteralish(markup)) return;
        context.report({ node, messageId: "rawHtml", data: { sink: "insertAdjacentHTML" } });
      },
      // The same props written as an object: a spread (`<div {...props} />`),
      // `createElement("div", props)` or `jsx("div", props)`. A property sink
      // as a key is held wherever the object is written: it may be copied onto
      // an element by a call the rule does not see.
      Property(node: TSESTree.Property) {
        if (node.parent.type !== "ObjectExpression") return;
        const name = propertyName(node);
        if (name === "dangerouslySetInnerHTML") {
          context.report({ node, messageId: "rawHtml", data: { sink: "dangerouslySetInnerHTML" } });
          return;
        }
        if (isSink(name) && !isLiteralish(node.value)) {
          context.report({ node, messageId: "rawHtml", data: { sink: name } });
        }
      },
      JSXAttribute(node: TSESTree.JSXAttribute) {
        if (node.name.type !== "JSXIdentifier") return;
        if (node.name.name === "dangerouslySetInnerHTML") {
          context.report({ node, messageId: "rawHtml", data: { sink: "dangerouslySetInnerHTML" } });
          return;
        }
        if (node.name.name.toLowerCase() !== "srcdoc") return;
        // A string literal, or an expression holding one, states the markup the
        // file renders; anything else is a value the file does not show.
        const value = node.value;
        const literal =
          value !== null &&
          (value.type === "Literal"
            ? typeof value.value === "string"
            : value.type === "JSXExpressionContainer" && isLiteralish(value.expression));
        if (!literal) context.report({ node, messageId: "rawHtml", data: { sink: node.name.name } });
      },
    };
  },
});
