/**
 * `no-vendor-call-outside-connector` (`ARCH-18`): a vendor reached from a
 * capability or a surface has no token boundary, no error mapping and no
 * `connector_call_failed` line. The rule reads every file of an app outside
 * its connectors directories, its tests and `ui/`, and cannot see whose grant
 * a call carries, so it over-approximates. A vendor call is:
 *
 * - a value import of a vendor SDK or a vendor OAuth client on the `vendors`
 *   list (the vendors whose APIs act on a user's grant: mail, calendar,
 *   files, chat, code, CRM, accounting), and an MCP client: the MCP SDK's
 *   `client/` modules and `@yourfriendaaron/capability/remote-mcp`, which
 *   reach a vendor's remote MCP server on the user's grant. The SDK's
 *   server and shared types reach no vendor and pass;
 * - a value import of an HTTP client (`httpClients`); `request`, `get` or
 *   `connect` imported from Node's `http`, `https` or `http2`, or called on
 *   that module's binding. `createServer` is a server and passes;
 * - `fetch(…)`, bare or on `globalThis`, `window` or `self`, unless its
 *   address is a literal path on the app's own origin or a literal URL whose
 *   host is in `appHosts`. An address the rule cannot read is refused: it
 *   cannot tell the app's kernel from a vendor;
 * - `fetch` kept under another name: a declaration, an assignment, a default
 *   parameter, an export, `fetch.call(…)`;
 * - `x.fetch(…)` on any object when the address is a literal URL to a host
 *   outside `appHosts`.
 *
 * What is none of these and still refused is allowed by an `allow` entry
 * `{ file, call, reason }`. `file` is a glob. `call` is the package, the
 * host, or the address expression as written (`config.kernelUrl`, which also
 * allows a template or a `new URL(path, base)` that starts from it): the
 * narrow entry for the kernel token exchange an app writes itself. `fetch`
 * as `call` allows every `fetch` in the file. `reason` says why this is no
 * delegated-grant vendor (the kernel, a model client, another app's API, a
 * service integration). An entry with no reason, or whose `file` or `call`
 * is a bare wildcard, allows nothing and is itself reported. The lint
 * configuration is the only place an exemption lives; an inline disable is
 * not one.
 *
 * A service integration (`CONN-12`) acts as the platform with no user to
 * delegate for, so where its file lives says nothing about the grant it
 * carries. A file that acquires an application token by client credentials
 * (`acquireTokenByClientCredential`, `ClientSecretCredential`,
 * `ClientCertificateCredential`, a `client_credentials` grant) and names no
 * user-token flow (`getDelegatedToken`, `acquireTokenOnBehalfOf`,
 * `acquireTokenByCode`, `acquireTokenSilent`, `acquireTokenByRefreshToken`,
 * `OnBehalfOfCredential`, `AuthorizationCodeCredential`,
 * `DeviceCodeCredential`, `InteractiveBrowserCredential`, an
 * `authorization_code`, `refresh_token` or jwt-bearer grant) holds no user's
 * grant, and the rule reads nothing in it, wherever it sits. A delegated
 * token cannot reach it from elsewhere: outside a connectors directory its
 * accessor is refused (`no-delegated-token-outside-connector`, `CONN-05a`).
 *
 * Outside the rule: the kernel's own `fetch`, which reaches the identity
 * provider and is never a connector (`CONN-01`); `fetch` or
 * `fetch.bind(globalThis)` passed as an argument or a property, which is how
 * a connector is wired; `ui/`, which runs in the browser, where no delegated
 * token ever is (`CONN-05`).
 *
 * Not caught: a vendor package not on the list (add it to `vendors`); an
 * injected `deps.fetch` called with an address built at run time; `fetch`
 * destructured from `globalThis` or handed on by a wrapper function; an
 * `import()` whose specifier is built at run time; a call made by a package
 * the app imports; `XMLHttpRequest`, a socket, a child process; an `allow`
 * entry that matches no file, or whose reason is untrue.
 */

import type { TSESTree } from "@typescript-eslint/utils";
import { classifyFile, located } from "../layout.js";
import { ALLOW_SCHEMA, type AllowEntry, allowFor, isAppCode, namesPackage } from "../app-code.js";
import { nameOf, textOf } from "../ast.js";
import { createRule } from "../create-rule.js";
import { type ImportSite, importVisitor, valueNames } from "../imports.js";
import { cite } from "../../cite.js";

type Options = [
  {
    outside?: string[];
    connectors?: string[];
    kernel?: string[];
    vendors: string[];
    httpClients: string[];
    appHosts: string[];
    allow: AllowEntry[];
  },
];
type MessageIds = "vendorSdk" | "httpClient" | "vendorFetch" | "undecidedFetch" | "aliasedFetch" | "faultyAllow";

const VENDORS = [
  "googleapis", "@googleapis/**", "@google-cloud/local-auth", "google-auth-library", "@azure/msal-node",
  "simple-oauth2", "openid-client", "arctic", "@microsoft/microsoft-graph-client",
  "@microsoft/microsoft-graph-client/**", "@microsoft/msgraph-sdk", "@microsoft/msgraph-sdk-*", "@slack/**",
  "octokit", "@octokit/**", "@gitbeaker/**", "@hubspot/**", "jsforce", "@jsforce/**", "@salesforce/**",
  "@notionhq/**", "dropbox", "box-node-sdk", "box-typescript-sdk-gen", "xero-node", "intuit-oauth",
  "node-quickbooks", "@linear/sdk", "jira.js", "@atlassian/**", "asana", "@zoom/**", "@mailchimp/**",
  "@docusign/**", "docusign-esign", "airtable", "trello", "@pipedrive/**", "pipedrive", "@zendesk/**",
  "node-zendesk", "intercom-client", "@shopify/**", "discord.js", "@discordjs/**",
  "@modelcontextprotocol/sdk/client/**", "@yourfriendaaron/capability/remote-mcp",
];
const HTTP_CLIENTS = [
  "axios", "axios/**", "got", "ky", "ky/**", "undici", "node-fetch", "cross-fetch", "isomorphic-fetch",
  "superagent", "needle", "request", "request-promise", "request-promise-native", "ofetch", "wretch", "phin",
];
const NODE_HTTP = new Set(["http", "https", "http2", "node:http", "node:https", "node:http2"]);
const NODE_HTTP_CALLS = new Set(["request", "get", "connect"]);
const GLOBALS = new Set(["globalThis", "window", "self"]);
const SUFFIX = `${cite("ARCH-18")}.`;
/** How a file acquires an application token: client credentials, no user present. */
const CLIENT_CREDENTIALS = new Set(["acquireTokenByClientCredential", "ClientSecretCredential", "ClientCertificateCredential", "client_credentials"]);
/** How a file acquires or holds a user's token. */
const USER_TOKEN = new Set([
  "getDelegatedToken", "acquireTokenOnBehalfOf", "acquireTokenByCode", "acquireTokenSilent", "acquireTokenByRefreshToken",
  "acquireTokenByDeviceCode", "acquireTokenByUsernamePassword", "OnBehalfOfCredential", "AuthorizationCodeCredential",
  "DeviceCodeCredential", "InteractiveBrowserCredential", "UsernamePasswordCredential", "authorization_code", "refresh_token",
  "urn:ietf:params:oauth:grant-type:jwt-bearer", "on_behalf_of",
]);

/** The file acquires an application token by client credentials and names no user-token flow (`CONN-12`). */
function serviceIntegration(tokens: readonly TSESTree.Token[]): boolean {
  let clientCredentials = false;
  for (const token of tokens) {
    if (token.type !== "Identifier" && token.type !== "String" && token.type !== "Template") continue;
    const words = token.type === "Identifier" ? [token.value] : token.value.replace(/^[`'"]|[`'"]$/g, "").split(/[^\w:.-]+/);
    for (const word of words) {
      if (USER_TOKEN.has(word)) return false;
      if (CLIENT_CREDENTIALS.has(word)) clientCredentials = true;
    }
  }
  return clientCredentials;
}

export default createRule<Options, MessageIds>({
  name: "no-vendor-call-outside-connector",
  meta: {
    type: "problem",
    docs: {
      description:
        "Outside a connectors directory, app code imports no vendor SDK or HTTP client and calls fetch only on its own origin, or carries an allow entry with its reason.",
      enforces: ["ARCH-18"],
    },
    messages: {
      vendorSdk:
        `'{{source}}' is a vendor's SDK outside a connectors directory. A third-party service is reached through the domain's connector: ${SUFFIX}`,
      httpClient:
        `'{{source}}' is an HTTP client outside a connectors directory, and this rule cannot see where it calls. Move the vendor call into the domain's connector, or give this file an allow entry with its reason: ${SUFFIX}`,
      vendorFetch:
        `fetch reaches '{{host}}' outside a connectors directory. A third-party service is reached through the domain's connector; a host of this platform goes in appHosts: ${SUFFIX}`,
      undecidedFetch:
        `fetch is called outside a connectors directory with an address this rule cannot read ('{{address}}'). Move a vendor call into the domain's connector, or give that address an allow entry with its reason: ${SUFFIX}`,
      aliasedFetch:
        `fetch is kept under another name outside a connectors directory, where this rule cannot follow it. Call it in the domain's connector; to wire a connector, pass fetch itself as the argument or the property: ${SUFFIX}`,
      faultyAllow:
        `The allow entry for '{{call}}' in '{{file}}' {{fault}}, so it allows nothing. Name the file and the call, and say why this is not a vendor holding a user's grant: ${SUFFIX}`,
    },
    schema: [
      {
        type: "object",
        properties: {
          outside: { type: "array", items: { type: "string" } },
          connectors: { type: "array", items: { type: "string" } },
          kernel: { type: "array", items: { type: "string" } },
          vendors: { type: "array", items: { type: "string" } },
          httpClients: { type: "array", items: { type: "string" } },
          appHosts: { type: "array", items: { type: "string" } },
          allow: ALLOW_SCHEMA,
        },
        additionalProperties: false,
      },
    ],
  },
  defaultOptions: [
    {
      vendors: VENDORS,
      httpClients: HTTP_CLIENTS,
      appHosts: [],
      allow: [],
    },
  ],
  create(context, [options]) {
    const here = classifyFile(context);
    if (!isAppCode(context) || located(context, options.outside, here.layer === "ui")) return {};
    if (located(context, options.connectors, here.layer === "connector")) return {};
    if (serviceIntegration(context.sourceCode.ast.tokens)) return {};

    const { faulty, allowed } = allowFor(options.allow, context);
    const inKernel = located(context, options.kernel, here.kernel);
    const appHosts = new Set(options.appHosts.map((host) => host.toLowerCase()));
    const httpNames = new Set<string>();
    const text = (node: TSESTree.Node): string => context.sourceCode.getText(node);

    /** `ours`, a host outside `appHosts`, or `undefined` for an address not written out. */
    const target = (node: TSESTree.Node | undefined): "ours" | { host: string } | undefined => {
      if (node === undefined) return undefined;
      if (node.type === "NewExpression" && nameOf(node.callee) === "URL" && node.arguments.length === 1) {
        return target(node.arguments[0]);
      }
      // A template's leading text decides only when it holds the whole host.
      const lead = node.type === "TemplateLiteral" && node.expressions.length > 0 ? node.quasis[0]?.value.cooked : undefined;
      const written = textOf(node) ?? (lead != null && /^https?:\/\/[^/]+\//i.test(lead) ? lead : undefined);
      if (written === undefined) return undefined;
      if (/^\/(?!\/)/.test(written) || /^\.{1,2}\//.test(written)) return "ours";
      const host = /^(?:[a-z][a-z0-9+.-]*:)?\/\/(?:[^/@]*@)?([^/:?#]+)/i.exec(written)?.[1]?.toLowerCase();
      if (host === undefined) return undefined;
      return appHosts.has(host) ? "ours" : { host };
    };
    /** What an entry may name for an address: the expression, or the one a template or `new URL` starts from. */
    const addresses = (node: TSESTree.Node | undefined): string[] => {
      if (node === undefined) return [];
      const out = [text(node)];
      if (node.type === "TemplateLiteral" && node.quasis[0]?.value.raw === "" && node.expressions[0] !== undefined) {
        out.push(text(node.expressions[0]));
      }
      if (node.type === "NewExpression" && nameOf(node.callee) === "URL") {
        out.push(...addresses(node.arguments[node.arguments.length - 1]));
      }
      return out;
    };
    const isGlobalFetch = (node: TSESTree.Node | null | undefined): boolean =>
      node != null &&
      ((node.type === "Identifier" && node.name === "fetch") ||
        (node.type === "MemberExpression" &&
          nameOf(node) === "fetch" &&
          node.object.type === "Identifier" &&
          GLOBALS.has(node.object.name)));
    const aliased = (node: TSESTree.Node, value: TSESTree.Node | null | undefined): void => {
      if (isGlobalFetch(value) && !inKernel && !allowed("fetch")) context.report({ node, messageId: "aliasedFetch" });
    };
    /** `fetch` or `fetch.bind(globalThis)` handed over as an argument or a property is wiring. */
    const wired = (node: TSESTree.Node): boolean => {
      const parent = node.parent;
      if (parent === undefined) return false;
      if (parent.type === "Property") return parent.value === node;
      return (parent.type === "CallExpression" || parent.type === "NewExpression") && parent.arguments.includes(node as TSESTree.Expression);
    };
    /** The binding a `require` or an awaited `import()` lands in. */
    const boundTo = (node: TSESTree.Node): TSESTree.Node | undefined => {
      const parent = node.parent;
      if (parent?.type === "AwaitExpression") return boundTo(parent);
      return parent?.type === "VariableDeclarator" && parent.init === node ? parent.id : undefined;
    };
    /** Node's `http`: a server passes, a client call does not. `true` when this import is a finding. */
    const nodeHttp = (node: TSESTree.Node): boolean => {
      if (node.type === "ImportDeclaration") {
        for (const specifier of node.specifiers) if (specifier.type !== "ImportSpecifier") httpNames.add(specifier.local.name);
        return valueNames(node)?.some((name) => NODE_HTTP_CALLS.has(name)) ?? false;
      }
      const id = boundTo(node);
      if (id?.type === "Identifier") {
        httpNames.add(id.name);
        return false;
      }
      if (id?.type !== "ObjectPattern") return true;
      return id.properties.some(
        (prop) => prop.type !== "Property" || prop.key.type !== "Identifier" || NODE_HTTP_CALLS.has(prop.key.name),
      );
    };

    const onImport = ({ source, node, typeOnly }: ImportSite): void => {
      if (typeOnly || allowed(source)) return;
      if (namesPackage(options.vendors, source)) {
        context.report({ node, messageId: "vendorSdk", data: { source } });
      } else if (namesPackage(options.httpClients, source) || (NODE_HTTP.has(source) && nodeHttp(node))) {
        context.report({ node, messageId: "httpClient", data: { source } });
      }
    };
    const imports = importVisitor(onImport) as {
      CallExpression: (node: TSESTree.CallExpression) => void;
      ImportExpression: (node: TSESTree.ImportExpression) => void;
    } & Record<string, (node: never) => void>;
    /** `import(\`x\`)` and `require(\`x\`)`: a template with no expression is a literal. */
    const templated = (node: TSESTree.Node, source: TSESTree.Node | undefined): void => {
      if (source?.type !== "TemplateLiteral") return;
      const written = textOf(source);
      if (written !== undefined) onImport({ source: written, node, typeOnly: false });
    };

    return {
      ...imports,
      Program(node: TSESTree.Program) {
        for (const { entry, fault } of faulty) {
          context.report({ node, messageId: "faultyAllow", data: { call: entry.call, file: entry.file, fault } });
        }
      },
      ImportExpression(node: TSESTree.ImportExpression) {
        imports.ImportExpression(node);
        templated(node, node.source);
      },
      CallExpression(node: TSESTree.CallExpression) {
        imports.CallExpression(node);
        const name = nameOf(node.callee);
        if (name === "require" && node.callee.type === "Identifier") templated(node, node.arguments[0]);
        if (
          name !== undefined &&
          NODE_HTTP_CALLS.has(name) &&
          node.callee.type === "MemberExpression" &&
          node.callee.object.type === "Identifier" &&
          httpNames.has(node.callee.object.name) &&
          !allowed(node.callee.object.name, text(node.callee))
        ) {
          context.report({ node, messageId: "httpClient", data: { source: text(node.callee) } });
        }
        if (inKernel || name !== "fetch") return;
        const address = node.arguments[0];
        if (allowed("fetch", ...addresses(address))) return;
        const to = target(address);
        if (to === "ours") return;
        if (to !== undefined) {
          if (!allowed(to.host)) context.report({ node, messageId: "vendorFetch", data: { host: to.host } });
          return;
        }
        if (isGlobalFetch(node.callee)) {
          context.report({ node, messageId: "undecidedFetch", data: { address: address === undefined ? "" : text(address) } });
        }
      },
      VariableDeclarator(node: TSESTree.VariableDeclarator) {
        aliased(node, node.init);
      },
      AssignmentExpression(node: TSESTree.AssignmentExpression) {
        // `deps.fetch = fetch` is wiring; `send = fetch` is another name.
        if (node.left.type === "Identifier") aliased(node, node.right);
      },
      AssignmentPattern(node: TSESTree.AssignmentPattern) {
        aliased(node, node.right);
      },
      ExportSpecifier(node: TSESTree.ExportSpecifier) {
        const from = node.parent.type === "ExportNamedDeclaration" ? node.parent.source : null;
        if (from === null) aliased(node, node.local.type === "Identifier" ? node.local : undefined);
      },
      MemberExpression(node: TSESTree.MemberExpression) {
        if (node.object.type !== "Identifier" || node.object.name !== "fetch") return;
        const call = node.parent;
        const bound = nameOf(node) === "bind" && call.type === "CallExpression" && call.callee === node && wired(call);
        if (!bound && !inKernel && !allowed("fetch")) context.report({ node, messageId: "aliasedFetch" });
      },
    };
  },
});
