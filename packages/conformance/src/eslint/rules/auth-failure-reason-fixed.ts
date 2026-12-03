/**
 * `auth-failure-reason-fixed` (`OBS-05b`): an authentication failure is logged
 * with a fixed `reason`, so no token, claim, code, state or verifier content
 * reaches a line through a message. On a call that logs `auth_failed` or
 * `token_verification_failed`, the `reason` field is one of:
 *
 * - a string literal from `AUTH_FAILURE_REASONS`;
 * - a `.reason` member (`InvalidToken.reason` is typed to the list);
 * - a name declared in the file whose type names `AuthFailureReason`, or a
 *   `const` whose initialiser is one of these;
 * - a call of a function declared in the file that returns
 *   `AuthFailureReason`;
 * - a conditional or `??` whose every branch is one of these.
 *
 * A `detail` field, which `auth_failed` carries for a sign-in refusal, is held
 * the same way against its own reason's closed set in
 * `SIGN_IN_REFUSAL_DETAILS`: a literal from that set (a reason the rule cannot
 * list admits every set's), a `.sign_in_detail` member, or a value typed
 * `SignInRefusalDetail`.
 *
 * The fields are read as run time writes them: a key read statically,
 * computed literal keys included, the last write winning, and an object
 * literal spread in, itself or through a `const` declared in the file
 * (`...detail` where `const detail = ok ? { detail: err.sign_in_detail } : {}`).
 * A `const` is followed only while nothing writes it after its declaration:
 * one assigned into (`detail.reason = …`) or handed to `Object.assign` is
 * not, nor is a `let`.
 *
 * Anything else is refused: an error's message, a template, a cast, a value
 * the rule cannot follow. So is a call with no `reason`, with fields that are
 * no object literal, or with a spread or computed key the rule cannot follow.
 *
 * Not caught: a failure path that logs nothing; a logger reached under a
 * method other than `internal`; an event name that is not a literal; a
 * `.reason` or `.sign_in_detail` member of something other than an
 * `InvalidToken`; a typed detail of another reason's set.
 */

import type { TSESLint, TSESTree } from "@typescript-eslint/utils";
import { keyOf } from "../ast.js";
import { createRule } from "../create-rule.js";
import { classifyFile, located, matchesFile } from "../layout.js";
import { cite } from "../../cite.js";

type Options = [{ paths: string[]; tests?: string[]; events: string[]; reasons: string[]; details?: Record<string, string[]> }];
type MessageIds = "computedReason" | "unknownReason" | "noReason" | "computedDetail" | "unknownDetail" | "unreadableFields";

/** `AUTH_FAILURE_REASONS` of `@yourfriendaaron/capability`; the test holds the two equal. */
export const FIXED_AUTH_FAILURE_REASONS = [
  "credentials_missing", "malformed", "expired", "signature_invalid", "key_not_found", "key_set_unavailable",
  "claims_invalid", "retained_token_expired", "operator_namespace", "session_invalid", "session_expired",
  "session_refresh_failed", "callback_invalid", "code_exchange_failed", "unverified",
] as const;

/** `SIGN_IN_REFUSAL_DETAILS` of `@yourfriendaaron/capability`: each sign-in reason's details; the test holds the two equal. */
export const FIXED_SIGN_IN_REFUSAL_DETAILS: Readonly<Record<string, readonly string[]>> = {
  callback_invalid: ["missing_params", "state_mismatch", "login_envelope_invalid", "provider_error"],
  code_exchange_failed: ["unreachable", "non_ok", "unparseable"],
  session_invalid: ["session_envelope_invalid", "session_unknown"],
  session_expired: ["idle_timeout", "absolute_timeout"],
  session_refresh_failed: ["refresh_ended", "refresh_unavailable"],
};

/** What a field's value is held to: its closed set, the member typed to it, and the type that names it. */
interface Vocabulary {
  values: ReadonlySet<string>;
  member: string;
  type: RegExp;
}

export default createRule<Options, MessageIds>({
  name: "auth-failure-reason-fixed",
  meta: {
    type: "problem",
    docs: {
      description:
        "An authentication-failure log line's reason is a literal from AUTH_FAILURE_REASONS or a value typed to it, never a computed message.",
      enforces: ["OBS-05b"],
    },
    messages: {
      computedReason:
        `The reason of '{{event}}' is not a fixed one: use a literal from AUTH_FAILURE_REASONS, an InvalidToken's .reason, or a value typed AuthFailureReason, never a message: ${cite("OBS-05b")}.`,
      unknownReason:
        `'{{reason}}' is not in AUTH_FAILURE_REASONS, so '{{event}}' is logged with a reason no alert or test knows: ${cite("OBS-05b")}.`,
      noReason:
        `'{{event}}' is logged with no reason the rule can read. Give it a reason field in an object literal: ${cite("OBS-05b")}.`,
      computedDetail:
        `The detail of '{{event}}' is not a fixed one: use a literal from SIGN_IN_REFUSAL_DETAILS, an InvalidToken's .sign_in_detail, or a value typed SignInRefusalDetail, never a message: ${cite("OBS-05b")}.`,
      unknownDetail:
        `'{{detail}}' is not a detail of {{reason}} in SIGN_IN_REFUSAL_DETAILS, so '{{event}}' is logged with a detail no alert or test knows: ${cite("OBS-05b")}.`,
      unreadableFields:
        `'{{event}}' is logged with a spread or a computed key the rule cannot follow, so its reason and detail cannot be read. Write them in the object literal, or spread a const object literal: ${cite("OBS-05b")}.`,
    },
    schema: [
      {
        type: "object",
        properties: {
          paths: { type: "array", items: { type: "string" } },
          tests: { type: "array", items: { type: "string" } },
          events: { type: "array", items: { type: "string" } },
          reasons: { type: "array", items: { type: "string" } },
          details: { type: "object", additionalProperties: { type: "array", items: { type: "string" } } },
        },
        additionalProperties: false,
      },
    ],
  },
  defaultOptions: [
    {
      paths: ["**/src/**"],
      events: ["auth_failed", "token_verification_failed"],
      reasons: [...FIXED_AUTH_FAILURE_REASONS],
    },
  ],
  create(context, [options]) {
    if (!matchesFile(context, options.paths) || located(context, options.tests, classifyFile(context).isTest)) return {};
    const source = context.sourceCode;
    const REASON: Vocabulary = { values: new Set(options.reasons), member: "reason", type: /\bAuthFailureReason\b/ };
    const details: Readonly<Record<string, readonly string[]>> = options.details ?? FIXED_SIGN_IN_REFUSAL_DETAILS;

    const declared = (id: TSESTree.Identifier): TSESLint.Scope.Definition | undefined => {
      for (let scope: TSESLint.Scope.Scope | null = source.getScope(id); scope !== null; scope = scope.upper) {
        const variable = scope.set.get(id.name);
        if (variable !== undefined) return variable.defs[0];
      }
      return undefined;
    };
    /**
     * The declarator of a `const` whose value is the one its initialiser
     * gives: never assigned into (`x.reason = …`, `x["reason"]++`, `delete
     * x.reason`) and never the target of `Object.assign`. A `let` or a written
     * object is a value the rule cannot follow, and so is a name a destructuring
     * pattern binds.
     */
    const settled = (id: TSESTree.Identifier): TSESTree.VariableDeclarator | undefined => {
      let variable: TSESLint.Scope.Variable | undefined;
      for (let scope: TSESLint.Scope.Scope | null = source.getScope(id); scope !== null && variable === undefined; scope = scope.upper) {
        variable = scope.set.get(id.name);
      }
      const [definition] = variable?.defs ?? [];
      if (variable?.defs.length !== 1 || definition?.type !== "Variable" || definition.parent.kind !== "const") return undefined;
      // A destructured name is a part of the initialiser, not the whole of it.
      if (definition.node.id.type !== "Identifier") return undefined;
      for (const reference of variable.references) {
        const at = reference.identifier;
        const parent = at.parent;
        // The member chain the reference heads: `x.reason`, `x.inner.reason`.
        let member: TSESTree.Node = at;
        while (member.parent?.type === "MemberExpression" && member.parent.object === member) member = member.parent;
        if (member !== at) {
          const use = member.parent;
          if (use?.type === "AssignmentExpression" && use.left === member) return undefined;
          if (use?.type === "UpdateExpression" || (use?.type === "UnaryExpression" && use.operator === "delete")) return undefined;
        }
        if (parent?.type === "CallExpression" && parent.arguments[0] === at && parent.callee.type === "MemberExpression") {
          const callee = parent.callee;
          const owner = callee.object.type === "Identifier" ? callee.object.name : undefined;
          const method = !callee.computed && callee.property.type === "Identifier" ? callee.property.name : undefined;
          if (owner === "Object" && method === "assign") return undefined;
        }
      }
      return definition.node;
    };
    const typed = (node: TSESTree.Node | null | undefined, vocabulary: Vocabulary): boolean =>
      node !== null && node !== undefined && vocabulary.type.test(source.getText(node));

    /** `undefined` when fixed; otherwise the literal that is not in the set, or `null` for a computed value. */
    const fault = (node: TSESTree.Node | null | undefined, vocabulary: Vocabulary, depth = 0): string | null | undefined => {
      if (node === null || node === undefined || depth > 4) return null;
      if (node.type === "Literal") {
        return typeof node.value === "string" ? (vocabulary.values.has(node.value) ? undefined : node.value) : null;
      }
      if (node.type === "MemberExpression") {
        return !node.computed && node.property.type === "Identifier" && node.property.name === vocabulary.member ? undefined : null;
      }
      if (node.type === "ConditionalExpression") {
        const first = fault(node.consequent, vocabulary, depth + 1);
        return first === undefined ? fault(node.alternate, vocabulary, depth + 1) : first;
      }
      if (node.type === "LogicalExpression" && node.operator !== "&&") {
        const first = fault(node.left, vocabulary, depth + 1);
        return first === undefined ? fault(node.right, vocabulary, depth + 1) : first;
      }
      if (node.type === "CallExpression" && node.callee.type === "Identifier") {
        const fn = declared(node.callee)?.node;
        if (fn?.type === "FunctionDeclaration") return typed(fn.returnType, vocabulary) ? undefined : null;
        return fn?.type === "VariableDeclarator" && fn.init !== null && "returnType" in fn.init && typed(fn.init.returnType, vocabulary)
          ? undefined
          : null;
      }
      if (node.type !== "Identifier") return null;
      const definition = declared(node);
      if (definition === undefined) return null;
      if (definition.type === "Parameter") return typed(definition.name.typeAnnotation, vocabulary) ? undefined : null;
      if (definition.node.type !== "VariableDeclarator") return null;
      // A destructuring pattern's annotation types the object, not the bound name.
      if (definition.node.id.type === "Identifier" && typed(definition.node.id.typeAnnotation, vocabulary)) return undefined;
      const bound = settled(node);
      return bound === undefined ? null : fault(bound.init, vocabulary, depth + 1);
    };

    /** The object literals a spread argument yields: itself, a declared name's initialiser, each branch of a conditional or `??`; `undefined` when it yields anything else. */
    const spreadObjects = (node: TSESTree.Node | null | undefined, depth = 0): TSESTree.ObjectExpression[] | undefined => {
      if (node === null || node === undefined || depth > 4) return undefined;
      if (node.type === "ObjectExpression") return [node];
      const both = (a: TSESTree.Node, b: TSESTree.Node): TSESTree.ObjectExpression[] | undefined => {
        const left = spreadObjects(a, depth + 1);
        const right = spreadObjects(b, depth + 1);
        return left === undefined || right === undefined ? undefined : [...left, ...right];
      };
      if (node.type === "ConditionalExpression") return both(node.consequent, node.alternate);
      if (node.type === "LogicalExpression") return both(node.left, node.right);
      if (node.type !== "Identifier") return undefined;
      const bound = settled(node);
      return bound === undefined ? undefined : spreadObjects(bound.init, depth + 1);
    };

    /**
     * The values each key of the fields may take, as run time writes them: a
     * later key replaces an earlier one, and a spread whose every branch writes
     * a key replaces it while one that may not adds to it. `undefined` when a
     * spread or a computed key is one the rule cannot follow.
     */
    const written = (object: TSESTree.ObjectExpression, depth = 0): Map<string, TSESTree.Node[]> | undefined => {
      const out = new Map<string, TSESTree.Node[]>();
      for (const property of object.properties) {
        if (property.type === "Property") {
          const key = keyOf(property);
          if (key === undefined) return undefined;
          out.set(key, [property.value]);
          continue;
        }
        const branches = depth > 4 ? undefined : spreadObjects(property.argument);
        if (branches === undefined) return undefined;
        const maps: Map<string, TSESTree.Node[]>[] = [];
        for (const branch of branches) {
          const map = written(branch, depth + 1);
          if (map === undefined) return undefined;
          maps.push(map);
        }
        for (const key of new Set(maps.flatMap((map) => [...map.keys()]))) {
          const values = maps.flatMap((map) => map.get(key) ?? []);
          out.set(key, maps.every((map) => map.has(key)) ? values : [...(out.get(key) ?? []), ...values]);
        }
      }
      return out;
    };

    /** The literal strings a value may be, or `undefined` when it may be one the rule cannot list. */
    const literals = (node: TSESTree.Node | null | undefined, depth = 0): string[] | undefined => {
      if (node === null || node === undefined || depth > 4) return undefined;
      if (node.type === "Literal") return typeof node.value === "string" ? [node.value] : undefined;
      const both = (a: TSESTree.Node, b: TSESTree.Node): string[] | undefined => {
        const left = literals(a, depth + 1);
        const right = literals(b, depth + 1);
        return left === undefined || right === undefined ? undefined : [...left, ...right];
      };
      if (node.type === "ConditionalExpression") return both(node.consequent, node.alternate);
      if (node.type === "LogicalExpression" && node.operator !== "&&") return both(node.left, node.right);
      if (node.type !== "Identifier") return undefined;
      const bound = settled(node);
      if (bound === undefined || bound.id.typeAnnotation !== undefined) return undefined;
      return literals(bound.init, depth + 1);
    };

    return {
      CallExpression(node: TSESTree.CallExpression) {
        const [first, second] = node.arguments;
        if (first?.type !== "Literal" || typeof first.value !== "string" || !options.events.includes(first.value)) return;
        if (node.callee.type !== "MemberExpression") return;
        const event = first.value;
        const fields = second?.type === "ObjectExpression" ? written(second) : undefined;
        if (second?.type === "ObjectExpression" && fields === undefined) {
          context.report({ node: second, messageId: "unreadableFields", data: { event } });
          return;
        }
        const reasons = fields?.get("reason") ?? [];
        if (reasons.length === 0) {
          context.report({ node, messageId: "noReason", data: { event } });
          return;
        }
        for (const reason of reasons) {
          const found = fault(reason, REASON);
          if (found === null) context.report({ node: reason, messageId: "computedReason", data: { event } });
          else if (found !== undefined) context.report({ node: reason, messageId: "unknownReason", data: { event, reason: found } });
        }
        // A detail is from its own reason's set; a reason the rule cannot list admits every set's.
        const named = reasons.map((reason) => literals(reason));
        const allowed = named.some((list) => list === undefined)
          ? Object.values(details).flat()
          : named.flatMap((list) => (list ?? []).flatMap((reason) => details[reason] ?? []));
        const shown = named.some((list) => list === undefined) ? "its reason" : `the reason ${[...new Set(named.flat())].join(" or ")}`;
        const DETAIL: Vocabulary = { values: new Set(allowed), member: "sign_in_detail", type: /\bSignInRefusalDetail\b/ };
        for (const detail of fields?.get("detail") ?? []) {
          const wrong = fault(detail, DETAIL);
          if (wrong === null) context.report({ node: detail, messageId: "computedDetail", data: { event } });
          else if (wrong !== undefined) context.report({ node: detail, messageId: "unknownDetail", data: { event, detail: wrong, reason: shown } });
        }
      },
    };
  },
});
