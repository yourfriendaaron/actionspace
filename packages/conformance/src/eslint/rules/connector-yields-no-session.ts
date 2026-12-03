/**
 * `connector-yields-no-session` (`CONN-04a`): a vendor's consent is not
 * sign-in. A connector that sets a cookie or makes a session lets whoever
 * controls the vendor account become a platform user, past the kernel. In an
 * app's connectors directory this reports:
 *
 * - a cookie write: the `Set-Cookie` header name; `setCookie(…)`;
 *   `res.cookie(name, value)`; `.set(…)` or `.append(…)` on `cookies`, on
 *   `cookies()` or on a binding made from `cookies()`; `serialize` from a
 *   cookie package; a header call handed a value named for a cookie; an
 *   assignment to `.cookie`;
 * - a platform session made or written: a bare call named for one
 *   (`createSession(…)`, `saveUserSession(…)`, `signIn(…)`); a write on
 *   `session`, `sessions` or `sessionStore`, bare or on the request, the
 *   context or `deps` (`req.session.save()`, `deps.sessions.create(…)`);
 *   `new Session(…)`; an assignment into `req.session…`;
 * - one handed back: `return session`, `return { sessionId }`,
 *   `return { ...session }`, unless the value came from a member call or a
 *   member read, which is a vendor's answer;
 * - an import of any of those writers by name, so an alias does not hide one.
 *
 * A vendor's own resource of that name is not the platform's session and is
 * not reported: `createUploadSession(…)`, `client.checkout.sessions.create(…)`,
 * `client.startSession()`, `new ClientSession(…)`, `{ uploadSessionUrl }`.
 * Reading the session is not reported either.
 *
 * A cookie that carries only the flow's own state (the OAuth `state`, a PKCE
 * verifier) is not a session; the rule cannot tell, so it takes an `allow`
 * entry `{ file, call, reason }`, `call` being the name the finding quotes.
 * An entry with no reason, or naming everything, allows nothing and is
 * itself reported.
 *
 * Not caught: a session written through a store, a table or a key under
 * another name (`db.insert(sessions)`, `kv.set("session:…")`); one returned
 * as a member (`return created.session`) or by a helper outside the
 * connectors directory; a header name built at run time; an identity handed
 * back under another name; a surface that signs a user in from what the
 * connector stored; whether an `allow` entry's reason is true.
 */

import type { TSESLint, TSESTree } from "@typescript-eslint/utils";
import { classifyFile, located } from "../layout.js";
import { ALLOW_SCHEMA, type AllowEntry, allowFor, isAppCode, namesPackage } from "../app-code.js";
import { nameOf, textOf } from "../ast.js";
import { createRule } from "../create-rule.js";
import { cite } from "../../cite.js";

type Options = [{ connectors?: string[]; allow: AllowEntry[] }];
type MessageIds = "yieldsSession" | "setsCookie" | "faultyAllow";

const COOKIE_WRITERS = new Set(["setCookie", "setSignedCookie"]);
const COOKIE_PACKAGES = ["cookie", "cookie-es", "@tinyhttp/cookie", "hono/utils/cookie", "cookie-signature"];
const COOKIE_JAR = /^cookies?(?:Store|Jar)?$/i;
const COOKIE_VALUE = /^(?:set)?cookie(?:Header|Value)?$/i;
const HEADER_WRITERS = new Set(["set", "append", "setHeader", "header"]);
const VERBS = "create|start|issue|mint|establish|open|begin|make|new|save|set|regenerate|write|store|put|insert|upsert|add|sign|seal";
/** `createSession`, `saveUserSession`, `setSessionCookie`; not `createUploadSession`. */
const SESSION_WRITER = new RegExp(`^(?:${VERBS})(?:User|Login|Auth|App|Platform|Kernel|Web|Browser)?Session(?:Cookie|Token|Id)?$`, "i");
const SIGN_IN = /^signIn(?:User)?$/;
const WRITE_VERB = new RegExp(`^(?:${VERBS})$`, "i");
const SESSION_OBJECT = /^(?:session|sessions|sessionStore)$/i;
const SESSION_CLASS = /^(?:Iron|User|Auth|Login|Web)?Session$/;
/** What a platform session hangs off: the request, the context, the wired dependencies. */
const PLATFORM_ROOT = /^(?:req|request|res|response|c|ctx|context|event|locals|deps|this)$/;
type Scope = TSESLint.Scope.Scope;
const YIELDED = /^(?:session|session_?id|session_?token|sessionCookie|cookie|setCookie)$/i;

export default createRule<Options, MessageIds>({
  name: "connector-yields-no-session",
  meta: {
    type: "problem",
    docs: {
      description: "A connector sets no cookie and makes, writes or returns no session, or carries an allow entry with its reason.",
      enforces: ["CONN-04a"],
    },
    messages: {
      yieldsSession:
        `This connector {{what}}. A connector never creates a session; its success is tokens stored: ${cite("CONN-04a")}.`,
      setsCookie:
        `This connector {{what}}. A connector never creates a session. A cookie that carries only the flow's own state takes an allow entry for '{{call}}' with its reason: ${cite("CONN-04a")}.`,
      faultyAllow:
        `The allow entry for '{{call}}' in '{{file}}' {{fault}}, so it allows nothing. Name the file and the call, and say why this is no session: ${cite("CONN-04a")}.`,
    },
    schema: [
      {
        type: "object",
        properties: { connectors: { type: "array", items: { type: "string" } }, allow: ALLOW_SCHEMA },
        additionalProperties: false,
      },
    ],
  },
  defaultOptions: [{ allow: [] }],
  create(context, [options]) {
    if (!isAppCode(context) || !located(context, options.connectors, classifyFile(context).layer === "connector")) return {};
    const { faulty, allowed } = allowFor(options.allow, context);
    const jars = new Set<string>();
    const serializers = new Set<string>();

    const session = (node: TSESTree.Node, call: string, what: string): void => {
      if (!allowed(call)) context.report({ node, messageId: "yieldsSession", data: { what } });
    };
    const cookie = (node: TSESTree.Node, call: string, what = `sets a cookie with '${call}'`): void => {
      if (!allowed(call)) context.report({ node, messageId: "setsCookie", data: { what, call } });
    };
    const writer = (node: TSESTree.Node, name: string): boolean => {
      if (COOKIE_WRITERS.has(name)) cookie(node, name);
      else if (SESSION_WRITER.test(name) || SIGN_IN.test(name)) session(node, name, `makes a session with '${name}'`);
      else return false;
      return true;
    };
    const unwrap = (node: TSESTree.Node): TSESTree.Node => (node.type === "AwaitExpression" ? unwrap(node.argument) : node);
    /** `session` bare, or one link below the request, the context or `deps`. */
    const platformSession = (node: TSESTree.Node): boolean => {
      if (node.type === "Identifier") return SESSION_OBJECT.test(node.name);
      if (node.type !== "MemberExpression" || !SESSION_OBJECT.test(nameOf(node) ?? "")) return false;
      return node.object.type === "ThisExpression" || (node.object.type === "Identifier" && PLATFORM_ROOT.test(node.object.name));
    };
    const isJar = (node: TSESTree.Node): boolean => {
      const at = unwrap(node);
      if (at.type === "CallExpression") return nameOf(at.callee) === "cookies";
      if (at.type === "Identifier") return jars.has(at.name) || COOKIE_JAR.test(at.name);
      return at.type === "MemberExpression" && COOKIE_JAR.test(nameOf(at) ?? "");
    };
    /** A vendor's answer: a member call or a member read, awaited or not. */
    const answer = (node: TSESTree.Node): boolean => {
      const at = unwrap(node);
      return at.type === "MemberExpression" || (at.type === "CallExpression" && at.callee.type === "MemberExpression");
    };
    /** Whether a name was bound to a vendor's answer. */
    const fromVendor = (node: TSESTree.Identifier): boolean => {
      for (let scope: Scope | null = context.sourceCode.getScope(node); scope !== null; scope = scope.upper) {
        const def = scope.set.get(node.name)?.defs[0]?.node;
        if (def === undefined) continue;
        return def.type === "VariableDeclarator" && def.init !== null && answer(def.init);
      }
      return false;
    };
    const yieldedValue = (node: TSESTree.Node): boolean => (node.type === "Identifier" ? !fromVendor(node) : !answer(node));
    const yielded = (node: TSESTree.Node | null | undefined): void => {
      if (node == null) return;
      if (node.type === "Identifier" && YIELDED.test(node.name) && !fromVendor(node)) session(node, node.name, `returns '${node.name}'`);
      if (node.type !== "ObjectExpression") return;
      for (const prop of node.properties) {
        if (prop.type === "SpreadElement") {
          const spread = prop.argument;
          if (spread.type === "Identifier" && YIELDED.test(spread.name) && !fromVendor(spread)) session(prop, spread.name, `returns '${spread.name}'`);
          continue;
        }
        const key = prop.key.type === "Identifier" && !prop.computed ? prop.key.name : textOf(prop.key);
        if (key !== undefined && YIELDED.test(key) && yieldedValue(prop.value)) session(prop, key, `returns '${key}'`);
      }
    };
    const header = (node: TSESTree.Node): void => {
      if (textOf(node)?.trim().toLowerCase() === "set-cookie") cookie(node, "Set-Cookie", "names the Set-Cookie header");
    };

    return {
      Program(node: TSESTree.Program) {
        for (const { entry, fault } of faulty) {
          context.report({ node, messageId: "faultyAllow", data: { call: entry.call, file: entry.file, fault } });
        }
      },
      Literal: header,
      TemplateLiteral: header,
      ImportDeclaration(node: TSESTree.ImportDeclaration) {
        if (node.importKind === "type" || !namesPackage(COOKIE_PACKAGES, node.source.value)) return;
        for (const specifier of node.specifiers) {
          if (specifier.type !== "ImportSpecifier") jars.add(specifier.local.name);
          else if ((specifier.imported.type === "Identifier" ? specifier.imported.name : specifier.imported.value) === "serialize") {
            serializers.add(specifier.local.name);
            cookie(specifier, "serialize");
          }
        }
      },
      ImportSpecifier(node: TSESTree.ImportSpecifier) {
        writer(node, node.imported.type === "Identifier" ? node.imported.name : node.imported.value);
      },
      VariableDeclarator(node: TSESTree.VariableDeclarator) {
        if (node.id.type !== "Identifier" || node.init === null) return;
        const init = unwrap(node.init);
        if (init.type === "CallExpression" && nameOf(init.callee) === "cookies") jars.add(node.id.name);
      },
      CallExpression(node: TSESTree.CallExpression) {
        const name = nameOf(node.callee);
        if (name === undefined) return;
        if (node.callee.type === "Identifier") {
          if (!writer(node, name) && name === "cookie" && node.arguments.length >= 2) cookie(node, "cookie");
          return;
        }
        if (node.callee.type !== "MemberExpression") return;
        const on = node.callee.object;
        if (COOKIE_WRITERS.has(name)) return cookie(node, name);
        if (name === "cookie" && node.arguments.length >= 2) return cookie(node, "cookie");
        if (name === "serialize" && isJar(on)) return cookie(node, "serialize");
        if ((name === "set" || name === "append") && isJar(on)) return cookie(node, `cookies.${name}`);
        const value = node.arguments[1];
        if (HEADER_WRITERS.has(name) && value?.type === "Identifier" && (COOKIE_VALUE.test(value.name) || serializers.has(value.name))) {
          return cookie(node, value.name, `writes a header from '${value.name}'`);
        }
        if (WRITE_VERB.test(name) && platformSession(on)) {
          const text = context.sourceCode.getText(node.callee);
          session(node, text, `writes a session with '${text}'`);
        }
      },
      NewExpression(node: TSESTree.NewExpression) {
        const name = nameOf(node.callee);
        if (name !== undefined && SESSION_CLASS.test(name)) session(node, name, `makes a session with 'new ${name}'`);
      },
      AssignmentExpression(node: TSESTree.AssignmentExpression) {
        if (node.left.type !== "MemberExpression") return;
        if (nameOf(node.left) === "cookie") return cookie(node, "cookie", "assigns a cookie");
        for (let at: TSESTree.Node = node.left; at.type === "MemberExpression"; at = at.object) {
          if (platformSession(at) || platformSession(at.object)) {
            const text = context.sourceCode.getText(node.left);
            return session(node, text, `writes a session at '${text}'`);
          }
        }
      },
      ReturnStatement(node: TSESTree.ReturnStatement) {
        yielded(node.argument);
      },
      ArrowFunctionExpression(node: TSESTree.ArrowFunctionExpression) {
        if (node.body.type !== "BlockStatement") yielded(node.body);
      },
    };
  },
});
