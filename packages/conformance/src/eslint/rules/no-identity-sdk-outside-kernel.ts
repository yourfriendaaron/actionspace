/**
 * `no-identity-sdk-outside-kernel` (`JWT-01`): an app that signs a token or
 * talks to the identity provider is a second issuer, and every verifier then
 * trusts a key the kernel does not hold. In an app other than the kernel this
 * reports a value import of an identity provider's SDK; an import of a token
 * library that brings a signer, by name or as the whole module (a default,
 * namespace, dynamic or `require` import); and a generic OpenID Connect or
 * OAuth client outside a connectors directory, where a vendor's own flow
 * uses one (`CONN-02`). An app test takes its tokens from `createTestTokens`
 * in the capability runtime's `./testing` subpath.
 *
 * Outside its tests such an app also reaches a context only through the
 * library verifier: `../verifier-only.ts` holds those clauses, what they
 * miss, and the ids they carry.
 *
 * Not caught: a token signed with `node:crypto` or a library not listed (a
 * listed library's, provider's or OAuth client's subpaths are matched:
 * `arctic/providers/google`), a
 * provider reached by plain `fetch`, a connector that signs a user in with
 * its vendor client, and code under `packages/`. A connector that signs a
 * vendor's assertion disables the rule there with its reason.
 */

import { createRule } from "../create-rule.js";
import { namesPackage } from "../app-code.js";
import { importVisitor, valueNames } from "../imports.js";
import { classifyFile, located, matchesFile } from "../layout.js";
import { cite } from "../../cite.js";
import {
  VERIFIER_ONLY_DEFAULTS, VERIFIER_ONLY_ENFORCES, VERIFIER_ONLY_MESSAGES, VERIFIER_ONLY_SCHEMA, verifierOnlyClauses,
} from "../verifier-only.js";
import type { VerifierOnlyMessageIds, VerifierOnlyOptions } from "../verifier-only.js";

type Options = [
  {
    kernel?: string[];
    providers: string[];
    tokenLibraries: string[];
    signers: string[];
    oauthClients: string[];
    connectors: string[];
    verifierOnly?: Partial<VerifierOnlyOptions>;
  },
];
type MessageIds =
  | "providerOutsideKernel" | "signerOutsideKernel" | "oauthClientOutsideConnector"
  | VerifierOnlyMessageIds;

const PROVIDERS = [
  "@azure/msal-*", "@auth0/**", "auth0", "@okta/**", "@clerk/**", "@workos-inc/**", "@kinde-oss/**",
  "@supabase/auth-*", "@supabase/gotrue-js", "next-auth", "next-auth/**", "@auth/**", "better-auth",
  "better-auth/**", "lucia", "passport", "passport-*", "oidc-provider", "firebase/auth",
  "firebase-admin/auth", "@aws-sdk/client-cognito-identity-provider", "amazon-cognito-identity-js",
  "keycloak-js", "keycloak-connect",
];
export const TOKEN_LIBRARIES = [
  "jose", "jsonwebtoken", "fast-jwt", "jwt-simple", "njwt", "paseto", "jws", "hono/jwt",
  "hono/utils/jwt", "hono/utils/jwt/**", "@fastify/jwt", "@tsndr/cloudflare-worker-jwt",
  "express-jwt", "express-oauth2-jwt-bearer", "koa-jwt", "aws-jwt-verify", "jwt-decode", "jwks-rsa", "jsrsasign",
  "@nestjs/jwt", "@hapi/jwt",
];
const OAUTH_CLIENTS = ["openid-client", "oauth4webapi", "arctic", "google-auth-library"];
const SIGNERS = [
  "SignJWT", "CompactSign", "FlattenedSign", "GeneralSign", "EncryptJWT", "UnsecuredJWT",
  "generateKeyPair", "generateSecret", "sign", "createSigner", "encode", "Jwt",
];

export default createRule<Options, MessageIds>({
  name: "no-identity-sdk-outside-kernel",
  meta: {
    type: "problem",
    docs: {
      description:
        "No app but the kernel imports an identity provider's SDK or a token signer, and outside its tests such an app reaches a context only through the library verifier: no token-library verifier, no cast to the context, no testing entry, and an authenticate that returns what verify() returned. In packages/capability/test, jwt.test.ts, jwt-strictness.test.ts, auth-failure-logging.test.ts and test-tokens.test.ts prove what that verifier refuses, surface-logging.test.ts the 401 at a surface's edge, context.test.ts the frozen context, and pipeline.test.ts the token id on the audit row.",
      enforces: ["JWT-01", ...VERIFIER_ONLY_ENFORCES],
    },
    messages: {
      providerOutsideKernel:
        `'{{source}}' is an identity provider's SDK. Only the kernel integrates with the provider; an app verifies the kernel's token: ${cite("JWT-01")}.`,
      signerOutsideKernel:
        `'{{source}}' is imported with a signer ({{names}}). Only the kernel issues tokens; an app verifies with createKernelVerifier from @yourfriendaaron/capability/jwt, and a test mints tokens with createTestTokens from @yourfriendaaron/capability/testing: ${cite("JWT-01")}.`,
      oauthClientOutsideConnector:
        `'{{source}}' is an OpenID Connect or OAuth client outside a connectors directory. Only the kernel signs a user in; a vendor's flow lives in the domain's connector: ${cite("JWT-01")}.`,
      ...VERIFIER_ONLY_MESSAGES,
    },
    schema: [
      {
        type: "object",
        properties: {
          kernel: { type: "array", items: { type: "string" } },
          providers: { type: "array", items: { type: "string" } },
          tokenLibraries: { type: "array", items: { type: "string" } },
          signers: { type: "array", items: { type: "string" } },
          oauthClients: { type: "array", items: { type: "string" } },
          connectors: { type: "array", items: { type: "string" } },
          verifierOnly: VERIFIER_ONLY_SCHEMA,
        },
        additionalProperties: false,
      },
    ],
  },
  defaultOptions: [
    {
      providers: PROVIDERS,
      tokenLibraries: TOKEN_LIBRARIES,
      signers: SIGNERS,
      oauthClients: OAUTH_CLIENTS,
      connectors: ["**/connectors/**"],
      verifierOnly: VERIFIER_ONLY_DEFAULTS,
    },
  ],
  create(context, [options]) {
    const here = classifyFile(context);
    if (here.app === undefined || located(context, options.kernel, here.kernel)) return {};

    // `namesPackage` matches a package or any subpath of it, whole and anchored: `./lib/passport` is none.
    const signers = new Set(options.signers);
    const inConnector = matchesFile(context, options.connectors);

    const verifierOnly = verifierOnlyClauses(context, options.verifierOnly, inConnector);

    const imports = importVisitor((site) => {
      const { source, node, typeOnly } = site;
      verifierOnly.onImport(site);
      if (typeOnly) return;
      if (namesPackage(options.providers, source)) {
        context.report({ node, messageId: "providerOutsideKernel", data: { source } });
        return;
      }
      if (namesPackage(options.oauthClients, source)) {
        if (!inConnector) context.report({ node, messageId: "oauthClientOutsideConnector", data: { source } });
        return;
      }
      // A subpath of a token library is that library (`jose/jwt/verify`, `jsonwebtoken/verify.js`).
      if (!namesPackage(options.tokenLibraries, source)) return;
      const brought = valueNames(node);
      const signing = brought?.filter((name) => signers.has(name));
      verifierOnly.onTokenLibrary(site, brought?.filter((name) => !signers.has(name)));
      if (signing !== undefined && signing.length === 0) return;
      context.report({
        node,
        messageId: "signerOutsideKernel",
        data: { source, names: signing === undefined ? "the whole module" : signing.join(", ") },
      });
    });
    return { ...imports, ...verifierOnly.visitors };
  },
});
