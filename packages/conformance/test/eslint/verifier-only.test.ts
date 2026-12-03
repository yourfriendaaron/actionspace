/**
 * The verifier-only clauses of `no-identity-sdk-outside-kernel`
 * (`src/eslint/verifier-only.ts`): `JWT-06`, `AUTHZ-01`, `SEC-10`, `SEC-15` and
 * the verifier sub-rules of `JWT-03`, `JWT-04`, `JWT-05` and `JWT-07`. Every
 * wiring the contracts allow passes with default options, the library's
 * examples lint clean as an app's source, and the scratch-app journey (a cast
 * context handed to `invoke`) is refused by `AUTHZ-01`.
 */

import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import tsParser from "@typescript-eslint/parser";
import { Linter } from "eslint";
import type { ESLint } from "eslint";
import { describe, expect, it } from "vitest";
import plugin from "../../src/eslint/index.js";
import rule from "../../src/eslint/rules/no-identity-sdk-outside-kernel.js";
import { capabilityFile, surfaceFile, tester } from "./tester.js";

const kernelFile = "/repo/apps/kernel/src/surfaces/rest.ts";
const testFile = "/repo/apps/crm/test/firm.test.ts";
const connectorFile = "/repo/apps/crm/src/connectors/sales/vendor.ts";
const serverFile = "/repo/apps/crm/src/server.ts";
const authFile = "/repo/apps/crm/src/auth.ts";
const uiFile = "/repo/apps/crm/ui/sign-in.ts";
const packageFile = "/repo/packages/capability/src/examples/invoice-approval/capability.ts";

const JWT = "@yourfriendaaron/capability/jwt";
const [defaults] = rule.defaultOptions ?? [];
if (defaults === undefined) throw new Error("the rule has no default options");

/** The library's factory and type, and a verifier bound to the factory. */
const LIB = `import { createKernelVerifier, type KernelVerifier } from "${JWT}";\n`;
const BOUND = `${LIB}const verifier = createKernelVerifier(config);\n`;
/** The library's web session (`IDN-09b`). */
const WEB = `import { createWebSession, type WebSession } from "@yourfriendaaron/capability/web-session";\n`;
const FORGED = "{ principal, acting_for, roles: [], scopes: ['crm:write'], claims: 'fresh', token }";
const EVERYTHING = `import { jwtVerify } from "jose";
  import { buildAuthzContext } from "@yourfriendaaron/capability/testing";
  import { caller } from "../test/helpers.js";
  const ctx = ${FORGED} as unknown as AuthzContext;
  await invoke(cap, input, fields as never, meta);
  mountRest(app, { authenticate: async () => ctx });`;

type Id = "authenticateUnverified" | "verifierBuiltHere" | "contextCast" | "castIntoContext" | "contextWritten";
const errors = (...ids: Id[]): { messageId: Id }[] => ids.map((messageId) => ({ messageId }));
const unverified = (count = 1): { messageId: Id }[] => errors(...Array.from({ length: count }, () => "authenticateUnverified" as const));
const source = (code: string, filename = surfaceFile): { code: string; filename: string } => ({ code, filename });
const refused = (code: string, ids: { messageId: string }[], filename = surfaceFile): { code: string; filename: string; errors: { messageId: never }[] } =>
  ({ code, filename, errors: ids as { messageId: never }[] });

tester.run("no-identity-sdk-outside-kernel: the verifier-only clauses", rule, {
  valid: [
    // ── `authenticate` verifies inside itself, on a verifier the file can show is the library's ──
    source(`${BOUND}mountRest(app, { registry, invoke, authenticate: (c, { correlation_id }) => verifier.verify(bearer(c), "fresh", { correlation_id }) });`),
    // The composition root builds the verifier and hands it in (new-app runsheet): a typed parameter,
    // a typed member of one, a destructured typed parameter, a member through a declared interface.
    source(`${LIB}export function mount(app: Hono, verifier: KernelVerifier): void {
      mountRest(app, {
        authenticate: async (c, request) => {
          const token = bearer(c);
          if (token === undefined) throw new InvalidToken();
          const ctx = await verifier.verify(token, session(c).stale ? "degraded" : "fresh", request);
          return ctx;
        },
      });
    }`),
    source(`${LIB}export function mount(app: Hono, deps: { verifier: KernelVerifier }): void {
      mountRest(app, { authenticate: (c) => deps.verifier.verify(bearer(c), "fresh") });
    }`),
    source(`${LIB}export function mount(app: Hono, { verifier }: { verifier: KernelVerifier }): void {
      mountRest(app, { authenticate: (c) => verifier.verify(bearer(c), "fresh") });
    }`),
    source(`${LIB}interface Deps { readonly verifier: KernelVerifier }
      export function mount(app: Hono, deps: Deps): void {
        const { verifier } = deps;
        mountRest(app, { authenticate: (c) => deps.verifier.verify(bearer(c), "fresh") });
        runCli(args, { authenticate: () => verifier.verify(readToken(), "fresh") });
      }`),
    // A member whose type another file declares, annotated here: the compiler holds the annotation.
    source(`${LIB}export function mount(app: Hono, deps: AppDeps): void {
      const verifier: KernelVerifier = deps.verifier;
      mountRest(app, { authenticate: (c) => verifier.verify(bearer(c), "fresh") });
    }`),
    // The verifier built in src/server.ts and imported; that file is held by the export's name.
    source(`import { verifier } from "../server.js"; mountRest(app, { authenticate: (c) => verifier.verify(bearer(c), "fresh") });`),
    source(`import { kernelVerifier as v } from "../server.js"; mountRest(app, { authenticate: (c) => v.verify(bearer(c), "fresh") });`),
    source(`${LIB}export const verifier = createKernelVerifier(config);`, serverFile),
    source(`${LIB}export const verifier: KernelVerifier = createKernelVerifier(config); export { verifier as kernelVerifier };`, serverFile),
    source(`export { verifier } from "./verifier.js";`, serverFile),
    source(`${LIB}export function makeVerifier(config: Config): KernelVerifier { return createKernelVerifier(config); }`, serverFile),
    // A class holding the verifier it was handed.
    source(`${LIB}class Surface {
      private readonly held: KernelVerifier;
      constructor(private readonly verifier: KernelVerifier, other: KernelVerifier) { this.held = other; }
      mount(app: Hono): void {
        mountRest(app, { authenticate: (c) => this.verifier.verify(bearer(c), "fresh") });
        runCli(args, { authenticate: () => this.held.verify(readToken(), "fresh") });
      }
    }`),
    // A verifier built on first use.
    source(`${LIB}let verifier: KernelVerifier | undefined;
      function current(): KernelVerifier { return (verifier ??= createKernelVerifier(config)); }
      mountRest(app, { authenticate: (c) => (verifier ??= createKernelVerifier(config)).verify(bearer(c), "fresh") });
      runCli(args, { authenticate: () => current().verify(readToken(), "fresh") });`),
    // A helper in the same file, a refusal that never returns, and both arms verified (AUTHZ-08).
    source(`${BOUND}const check = (token: string) => verifier.verify(token, "fresh");
      function refuse(): never { throw new InvalidToken(); }
      const deny = () => { throw new InvalidToken(); };
      mountRest(app, { authenticate: async (c) => {
        const token = bearer(c);
        if (token === undefined) return refuse();
        if (blocked(c)) return deny();
        if (malformed(token)) return Promise.reject(new InvalidToken());
        return check(token);
      } });
      runCli(args, { authenticate: () => (interactive ? verifier.verify(a, "fresh") : verifier.verify(b, "degraded")) });`),
    source(`${BOUND}const authenticate = async (c) => {
        let ctx;
        try { ctx = await verifier.verify(bearer(c), "fresh"); } catch (err) { log(err); throw err; }
        return ctx;
      };
      mountRest(app, { authenticate, other: (c) => 1 });`),
    source(`import * as jwt from "${JWT}";
      const verifier = jwt.createKernelVerifier(config);
      export function mount(typed: jwt.KernelVerifier): void {
        mountRest(app, { authenticate: (c) => verifier.verify(bearer(c), "fresh") });
        runCli(args, { authenticate: () => typed.verify(readToken(), "fresh") });
      }`),
    // Refuses every caller, and builds no context.
    source("mountRest(app, { authenticate: async () => { throw new InvalidToken(); } });"),
    // One `authenticate` shared by the app's surfaces: read in its own file, imported by name.
    source(`import { authenticate } from "../auth.js"; mountRest(app, { authenticate }); runCli(args, { authenticate: authenticate });`),
    source(`import { verifier } from "./server.js";
      export async function authenticate(c: Context): Promise<AuthzContext> { return verifier.verify(bearer(c), "fresh"); }`, authFile),
    source(`${BOUND}const authenticate = (c: Context) => verifier.verify(bearer(c), "fresh"); export { authenticate };`, authFile),
    source(`export { authenticate } from "./session.js";`, authFile),
    source(`${BOUND}class Deps { authenticate = (c) => verifier.verify(bearer(c), "fresh"); }
      class Other { async authenticate(c) { return verifier.verify(bearer(c), "fresh"); } }`),
    // A type, a destructuring and a read are not a definition.
    source(`interface Deps { authenticate: (c: Context) => Promise<AuthzContext> }
      function mount(app: Hono, deps: Deps) { const { authenticate } = deps; const held = deps.authenticate; mountRest(app, deps); }`),
    // Not a surface's: a sign-in helper in the interface, a vendor client's option in a connector.
    source(`export const session = { authenticate: () => window.location.assign("/sign-in") };
      export function authenticate(): void { window.location.assign("/sign-in"); }`, uiFile),
    source("const client = new VendorClient({ authenticate: () => vendorKey }); client.authenticate = () => otherKey;", connectorFile),
    {
      code: "const client = new VendorClient({ authenticate: () => vendorKey });",
      filename: "/repo/apps/crm/src/lib/vendor-client.ts",
      options: [{ ...defaults, verifierOnly: { authenticateExempt: [{ file: "**/src/lib/vendor-client.ts", reason: "the vendor SDK's own option" }] } }],
    },

    // The library's web session (`IDN-09b`) returns what its verify function returned, on each call.
    source(`${BOUND}${WEB}const session = createWebSession(sessionOptions);
      mountRest(app, { authenticate: (c) => session.authenticate(c, (token) => verifier.verify(token, "fresh")) });`),
    source(`${LIB}${WEB}interface WebOptions { readonly verifier: KernelVerifier }
      export function buildWeb(options: WebOptions): Hono {
        const session = createWebSession(sessionOptions);
        const resolveCaller = async (c: Context, correlationId: string) => {
          const authorization = c.req.header("authorization");
          if (authorization !== undefined) return options.verifier.verify(bearer(authorization), "fresh", { correlation_id: correlationId });
          const ctx = await session.authenticate(c, (token) => options.verifier.verify(token, "fresh", { correlation_id: correlationId }));
          await bindOnce(ctx);
          return ctx;
        };
        mountRest(app, { authenticate: (c, request) => resolveCaller(c, request.correlation_id) });
        return app;
      }`),
    source(`${LIB}${WEB}export function mount(app: Hono, session: WebSession, verifier: KernelVerifier): void {
      const verify = (token: string) => verifier.verify(token, "fresh");
      mountRest(app, { authenticate: (c) => session.authenticate(c, verify) });
    }`),

    // ── A cast that yields no context ──
    source(`import type { AuthzContext } from "@yourfriendaaron/capability";
      const sessions = new Map<string, AuthzContext>();
      export function visible(ctx: AuthzContext): boolean { return ctx.scopes.includes("crm:read"); }
      const out = await invoke(cap, input, ctx, meta);
      const fields = { roles: [] } satisfies Partial<AuthzContext>;
      const scopes = ["crm:read"] as const;
      const firm = row as Firm;
      function isFirm(x: unknown): x is Firm { return true; }
      declare const build: string;`),
    source(`type Handler = (ctx: AuthzContext, input: Input) => Promise<Out>;
      const direct = table[name] as (ctx: AuthzContext, input: Input) => Promise<Out>;
      const aliased = table[name] as Handler;`),
    source(`interface Deps { run(ctx: AuthzContext): Promise<void>; invoke: Invoke }
      const deps = raw as Deps;`),
    // A type that holds a context is not the context; the hole is named in the rule's header.
    source(`interface Session { ctx: AuthzContext; id: string }
      const session = c.get("session") as Session;
      const vars = c.var as Env["Variables"];`),
    source(`const none = [] as AuthzContext[];
      const empty = undefined as AuthzContext | undefined;
      let held: AuthzContext | undefined = undefined as AuthzContext | undefined;
      const absent = null as AuthzContext | null;`),
    // A guard and an overload that are handed the context they return build none.
    source(`const isSet = (x: AuthzContext | undefined): x is AuthzContext => x !== undefined;
      function present(ctx: AuthzContext | undefined): asserts ctx is AuthzContext { if (ctx === undefined) throw new InvalidToken(); }
      function scoped(ctx: AuthzContext): AuthzContext;
      function scoped(ctx: AuthzContext, scope: string): AuthzContext;
      function scoped(ctx: AuthzContext, scope?: string): AuthzContext { return ctx; }
      function same(ctx: AuthzContext): AuthzContext { return ctx; }`),
    // Another package's `invoke`, and a cast on anything but the context.
    source(`import { LambdaClient } from "@aws-sdk/client-lambda";
      const lambda = new LambdaClient({});
      await lambda.invoke("fn", payload, opts as InvokeOptions);
      await lambda.invoke(command, payload, opts as InvokeOptions);
      await other.invoke("fn", payload, opts as InvokeOptions);
      await invoke(cap, input as Input, ctx, meta as InvocationMeta);
      await client.send(command, options, extra as RequestOptions);
      mountMcp(server, { ctx, app: name as string });
      const receipt = await webhook.verify(payload); receipt.checked = true; webhook.verify = stub;`),

    // ── The operator entry in a composition root ──
    source(`import { operatorContext } from "@yourfriendaaron/capability/operator"; const ctx = operatorContext(fields);`, serverFile),
    source(`import type { OperatorContext } from "@yourfriendaaron/capability/operator";`),

    // ── A token library ──
    source('import type { JWTPayload } from "jose";', capabilityFile),
    source('import { base64url, errors } from "jose";', capabilityFile),
    source('import { createRemoteJWKSet, jwtVerify } from "jose";', connectorFile),
    source('import { jwtVerify } from "jose/jwt/verify";', testFile),
    {
      code: 'import { decodeProtectedHeader } from "jose";',
      filename: capabilityFile,
      options: [{ ...defaults, verifierOnly: { tokenUtilities: ["decodeProtectedHeader"] } }],
    },

    // ── Outside the clauses: the kernel, a test, a package ──
    ...[
      kernelFile, testFile, packageFile,
      "/repo/apps/crm/src/firm.test.ts", "/repo/apps/crm/src/surfaces/rest.spec.ts", "/repo/apps/crm/e2e/sign-in.ts",
      "/repo/apps/crm/vitest.setup.ts", "/repo/apps/crm/src/lib/__tests__/helpers.ts", "/repo/apps/crm/src/capabilities/billing/test/fixtures.ts",
    ].map((filename) => source(EVERYTHING, filename)),
    // The legacy test options read the app root from the layout's `apps`
    // segment, so a repository that renames it keeps its tests exempt.
    {
      code: EVERYTHING,
      filename: "/repo/services/crm/test/firm.ts",
      settings: { actionspace: { layout: { apps: "services" } } },
      options: [{ ...defaults, verifierOnly: { tests: ["test/**"] } }],
    },
    source('import { caller } from "./helpers.js";'),
    source('import type { Fixture } from "../../test/fixtures.js";'),
  ],
  invalid: [
    // ── A second verifier (`JWT-06`): a token library in shipping source ──
    {
      code: 'import { jwtVerify } from "jose";',
      filename: surfaceFile,
      errors: [{ messageId: "verifierOutsideLibrary", data: { source: "jose", names: "jwtVerify" } }],
    },
    {
      code: 'import { createRemoteJWKSet, jwtVerify, errors, type JWTPayload } from "jose";',
      filename: capabilityFile,
      errors: [{ messageId: "verifierOutsideLibrary", data: { source: "jose", names: "createRemoteJWKSet, jwtVerify" } }],
    },
    ...[
      'import { verify } from "jsonwebtoken";',
      'import { verify as check } from "hono/jwt";',
      'export { jwtVerify } from "jose";',
      'import { createVerifier } from "fast-jwt";',
      // A library's subpath, and libraries that only verify or decode.
      'import { jwtVerify } from "jose/jwt/verify";',
      'import { expressjwt } from "express-jwt";',
      'import { CognitoJwtVerifier } from "aws-jwt-verify";',
      'import { JwtRsaVerifier } from "aws-jwt-verify/jwt-rsa";',
      'import { jwtDecode } from "jwt-decode";',
    ].map((code) => refused(code, [{ messageId: "verifierOutsideLibrary" }], capabilityFile)),
    // The whole module is the signer clause's, in source as in a test.
    refused('const jose = await import("jose");', [{ messageId: "signerOutsideKernel" }]),
    refused('const { verify } = require("jsonwebtoken");', [{ messageId: "signerOutsideKernel" }]),
    refused('import verify from "jsonwebtoken/verify.js";', [{ messageId: "signerOutsideKernel" }]),
    refused('import jwtDecode from "jwt-decode";', [{ messageId: "signerOutsideKernel" }]),

    // ── A second verifier: one this file builds, whatever its annotation ──
    refused(
      `${LIB}const verifier: KernelVerifier = { verify: async (token) => JSON.parse(atob(token.split(".")[1])) };
        mountRest(app, { authenticate: (c) => verifier.verify(bearer(c), "fresh") });`,
      errors("verifierBuiltHere", "authenticateUnverified"),
    ),
    refused(`${LIB}class Mine implements KernelVerifier { async verify(token) { return parse(token); } }`, errors("verifierBuiltHere")),
    refused(
      `${LIB}class Mine { verify(token) { return parse(token); } }
        const verifier: KernelVerifier = new Mine();
        function make(): KernelVerifier { return { verify: parse }; }
        const made: KernelVerifier = make();
        const cast: KernelVerifier = loose as KernelVerifier;
        const arrow = (): KernelVerifier => ({ verify: parse });`,
      errors("verifierBuiltHere", "verifierBuiltHere", "verifierBuiltHere", "verifierBuiltHere", "verifierBuiltHere"),
    ),
    refused(
      `${LIB}class Surface {
        private verifier: KernelVerifier = { verify: parse };
        mount(app: Hono): void { mountRest(app, { authenticate: (c) => this.verifier.verify(bearer(c), "fresh") }); }
      }
      class Late {
        private verifier: KernelVerifier;
        constructor() { this.verifier = { verify: parse }; }
        mount(app: Hono): void { mountRest(app, { authenticate: (c) => this.verifier.verify(bearer(c), "fresh") }); }
      }`,
      unverified(2),
    ),
    // An export under a verifier's name is held where it is defined, because its importers trust the name.
    refused("export const verifier = { verify: async (token) => parse(token) };", errors("verifierBuiltHere"), serverFile),
    refused("const fake = { verify: parse }; export { fake as verifier };", errors("verifierBuiltHere"), serverFile),
    refused('export { fake as kernelVerifier } from "./fake.js"; export { verifier } from "some-package";', errors("verifierBuiltHere", "verifierBuiltHere"), serverFile),
    // A verifier the file can show nothing about: another name, another package, outside the app, a connector's, an untyped member.
    ...[
      'import { other } from "../server.js"; mountRest(app, { authenticate: (c) => other.verify(bearer(c), "fresh") });',
      'import verifier from "../server.js"; mountRest(app, { authenticate: (c) => verifier.verify(bearer(c), "fresh") });',
      'import { verifier } from "some-package"; mountRest(app, { authenticate: (c) => verifier.verify(bearer(c), "fresh") });',
      'import { verifier } from "../../../../packages/shared/verifier.js"; mountRest(app, { authenticate: (c) => verifier.verify(bearer(c), "fresh") });',
      'import { verifier } from "../connectors/sales/verifier.js"; mountRest(app, { authenticate: (c) => verifier.verify(bearer(c), "fresh") });',
      'import { verifier } from "../../test/verifier.js"; const v = verifier;',
      "function mount(app: Hono, deps: AppDeps) { mountRest(app, { authenticate: (c) => deps.verifier.verify(bearer(c), 'fresh') }); }",
      "function mount(app: Hono, deps: { verifier: MyVerifier }) { mountRest(app, { authenticate: (c) => deps.verifier.verify(bearer(c), 'fresh') }); }",
      "const verifier = { verify: async (token) => parse(token) }; mountRest(app, { authenticate: (c) => verifier.verify(bearer(c)) });",
    ].map((code) => refused(code, code.includes("test/verifier") ? [{ messageId: "testCodeInSource" }] : unverified())),
    refused(
      // `KernelVerifier` and `createKernelVerifier` are the library's only when imported from it.
      `import { createKernelVerifier, type KernelVerifier } from "./my-verifier.js";
        const made = createKernelVerifier(config);
        function mount(typed: KernelVerifier) {
          mountRest(app, { authenticate: (c) => made.verify(bearer(c), "fresh") });
          runCli(args, { authenticate: () => typed.verify(token, "fresh") });
        }`,
      unverified(2),
    ),
    refused(`${BOUND}let swapped = createKernelVerifier(config); swapped = fake;
      mountRest(app, { authenticate: (c) => swapped.verify(bearer(c), "fresh") });`, unverified()),

    // ── `authenticate` verifies on each call, inside itself ──
    refused(`${BOUND}const held = await verifier.verify(process.env.TOKEN, "fresh"); mountRest(app, { authenticate: async () => held });`, unverified()),
    refused(`${BOUND}const pending = verifier.verify(process.env.TOKEN, "fresh"); mountRest(app, { authenticate: () => pending });`, unverified()),
    refused(
      `${LIB}export async function mount(app: Hono, verifier: KernelVerifier, token: string) {
        const ctx = await verifier.verify(token, "fresh");
        mountRest(app, { authenticate: async () => ctx });
        runCli(args, { authenticate: async () => { const again = ctx; return again; } });
      }`,
      unverified(2),
    ),
    refused(`${BOUND}const once = verifier.verify(token, "fresh"); const check = () => once; mountRest(app, { authenticate: () => check() });`, unverified()),
    // The web session's verify function must itself verify, on a verifier this file can show is the library's.
    refused(`${BOUND}${WEB}const session = createWebSession(sessionOptions);
      mountRest(app, { authenticate: (c) => session.authenticate(c, async () => forged) });`, unverified()),
    refused(`${LIB}${WEB}export function mount(app: Hono, options: { verify: (token: string) => Promise<AuthzContext> }): void {
      const session = createWebSession(sessionOptions);
      mountRest(app, { authenticate: (c) => session.authenticate(c, (token) => options.verify(token)) });
    }`, unverified()),
    refused(`${LIB}${WEB}export function mount(app: Hono, verify: (token: string) => Promise<AuthzContext>): void {
      const session = createWebSession(sessionOptions);
      mountRest(app, { authenticate: (c) => session.authenticate(c, verify) });
    }`, unverified()),
    // Only the library's session: one this file builds (its own authenticate refused too), or another package's, returns what it likes.
    refused(`${BOUND}${WEB}const session: WebSession = { authenticate: async () => forged, mount() {}, middleware: () => next };
      mountRest(app, { authenticate: (c) => session.authenticate(c, (token) => verifier.verify(token, "fresh")) });`, unverified(2)),
    refused(`${BOUND}import { createWebSession as other } from "other-session";
      const session = other(sessionOptions);
      mountRest(app, { authenticate: (c) => session.authenticate(c, (token) => verifier.verify(token, "fresh")) });`, unverified()),
    // A memo is refused: nothing shows it was set from this verify().
    refused(`${BOUND}mountRest(app, { authenticate: async (c) => c.get("ctx") ?? (await verifier.verify(bearer(c), "fresh")) });`, unverified()),
    ...[
      `mountRest(app, { authenticate: async (c) => c.get("ctx") });`,
      "mountRest(app, { authenticate: async (c) => JSON.parse(c.req.header('x-ctx')) });",
      "runCli(args, { authenticate: async () => { return cached; } });",
    ].map((code) => refused(code, unverified())),
    refused(
      // Verifies, then returns something else; a branch that skips the verifier; a helper or a refusal that does.
      `${BOUND}mountRest(app, { authenticate: async (c) => { await verifier.verify(bearer(c), "fresh"); return c.get("ctx"); } });
        runCli(args, { authenticate: async () => { if (local) return devContext; return verifier.verify(token, "fresh"); } });
        mountRest(app, { authenticate: async (c) => (trusted(c) ? held : verifier.verify(bearer(c), "fresh")) });
        mountRest(app, { authenticate: (c) => verifier.verify(bearer(c), "fresh").then(() => held) });
        const loose = (c) => c.get("ctx");
        mountRest(app, { authenticate: (c) => loose(c) });
        function fallback() { return devContext; }
        mountRest(app, { authenticate: (c) => (bearer(c) ? verifier.verify(bearer(c), "fresh") : fallback()) });
        mountRest(app, { authenticate: (c) => (bearer(c) ? verifier.verify(bearer(c), "fresh") : imported(c)) });`,
      unverified(7),
    ),
    refused(
      // A local that is ever given anything but verify()'s result; a loop binding; a destructuring.
      `${BOUND}mountRest(app, { authenticate: async (c) => {
          let ctx = await verifier.verify(bearer(c), "fresh");
          if (impersonating(c)) ctx = other;
          return ctx;
        } });
        mountRest(app, { authenticate: async (c) => { for (const ctx of verifier.verify(bearer(c), "fresh")) return ctx; } });
        mountRest(app, { authenticate: async (c) => { let ctx = await verifier.verify(bearer(c), "fresh"); [ctx] = [held]; return ctx; } });`,
      unverified(3),
    ),
    // What this file cannot read, and the rule reads nowhere else, is refused.
    ...[
      'import { authenticate } from "some-package"; mountRest(app, { authenticate });',
      'import { authenticate } from "../../../../packages/shared/auth.js"; mountRest(app, { authenticate });',
      'import { authenticate } from "../connectors/sales/auth.js"; mountRest(app, { authenticate });',
      'import { sessionAuth } from "../auth.js"; mountRest(app, { authenticate: sessionAuth });',
      'import { login as authenticate } from "../auth.js"; mountRest(app, { authenticate });',
      'import authenticate from "../auth.js"; mountRest(app, { authenticate });',
      "function mount(app: Hono, deps: Deps) { mountRest(app, { authenticate: deps.authenticate }); }",
      "mountRest(app, { authenticate: makeAuthenticate(verifier) });",
      "mountRest(app, { authenticate: (async () => held) as RestDeps['authenticate'] });",
      "function mount(authenticate) { mountRest(app, { authenticate }); }",
      // Other ways to define the property.
      "mountRest(app, { 'authenticate': async () => held });",
      "mountRest(app, { async authenticate() { return held; } });",
      "class Deps { authenticate = async () => held; }",
      "class Deps { async authenticate() { return held; } }",
      "deps.authenticate = async () => held;",
      "deps['authenticate'] = async () => held;",
    ].map((code) => refused(code, unverified())),
    // The defining file of a shared `authenticate` is held by the name, wherever it is in the app.
    refused('export async function authenticate(c: Context): Promise<AuthzContext> { return c.get("ctx"); }', unverified(), authFile),
    refused("export const authenticate = makeAuthenticate(); mountRest(app, { authenticate });", unverified(), authFile),
    refused("const loose = async (c) => c.get('ctx'); export { loose as authenticate };", unverified(), authFile),
    refused('export { login as authenticate } from "./session.js"; export { authenticate } from "some-package";', unverified(2), authFile),
    // A surface mounted from a connectors or interface directory is still a surface.
    refused("mountRest(app, { authenticate: async () => held });", unverified(), connectorFile),
    refused("runCli(args, { authenticate: async () => held });", unverified(), uiFile),
    {
      // An exemption with no reason exempts nothing, and says so.
      code: "const client = new VendorClient({ authenticate: () => vendorKey });",
      filename: "/repo/apps/crm/src/lib/vendor-client.ts",
      options: [{ ...defaults, verifierOnly: { authenticateExempt: [{ file: "**/src/lib/vendor-client.ts", reason: " " }] } }],
      errors: [{ messageId: "exemptWithoutReason", data: { file: "**/src/lib/vendor-client.ts" } }, { messageId: "authenticateUnverified" }],
    },

    // ── A cast to the context (`AUTHZ-01`) ──
    {
      code: `const ctx = ${FORGED} as AuthzContext;`,
      filename: surfaceFile,
      errors: [{ messageId: "contextCast", data: { how: "casts a value to", type: "AuthzContext" } }],
    },
    ...[
      `const ctx = ${FORGED} as unknown as AuthzContext;`,
      `const ctx = <AuthzContext>${FORGED};`,
      `const ctx = <AuthzContext><unknown>${FORGED};`,
      `const ctx = (${FORGED} satisfies AuthzFields) as AuthzContext;`,
      `const ctx = (${FORGED} satisfies AuthzFields as unknown) as AuthzContext;`,
      `const ctx = ${FORGED} as OperatorContext;`,
      // A wrapper, an array or a union of the context, a qualified or inline-import name.
      "const ctx = load() as Promise<AuthzContext>;",
      "const ctx = fields as Readonly<AuthzContext> | undefined;",
      "const [ctx] = [fields] as AuthzContext[];",
      "const ctx = fields as capability.AuthzContext;",
      'const ctx = fields as import("@yourfriendaaron/capability").AuthzContext;',
      // The type of a real context, borrowed.
      "function forge(real: AuthzContext) { return forged as unknown as typeof real; }",
      // A directory named `test` above the repository exempts nothing.
    ].map((code) => refused(code, errors("contextCast"))),
    refused(`${BOUND}async function forge(c) { const real = await verifier.verify(bearer(c), "fresh"); return forged as unknown as typeof real; }`, errors("contextCast")),
    refused("const ctx = fields as AuthzContext;", errors("contextCast"), "/home/dev/test/repo/apps/crm/src/surfaces/rest.ts"),
    {
      code: 'import type { AuthzContext as Caller } from "@yourfriendaaron/capability"; const ctx = fields as Caller;',
      filename: surfaceFile,
      errors: [{ messageId: "contextCast", data: { how: "casts a value to", type: "Caller" } }],
    },
    refused("type Caller = AuthzContext; type Held = Caller | undefined; const ctx = fields as Held;", errors("contextCast")),
    refused("interface Session extends AuthzContext { id: string } const s = fields as unknown as Session;", errors("contextCast")),
    // A predicate, an overload signature and a `declare` that yield a context from none.
    {
      code: "function isContext(value: unknown): value is AuthzContext { return true; }",
      filename: surfaceFile,
      errors: [{ messageId: "contextCast", data: { how: "asserts, unchecked, that a value is", type: "AuthzContext" } }],
    },
    refused("function assertContext(value: unknown): asserts value is AuthzContext {}", errors("contextCast")),
    refused("function isContext(value: unknown, real: AuthzContext): value is AuthzContext { return true; }", errors("contextCast")),
    refused("function load(raw: string): AuthzContext; function load(raw: any) { return JSON.parse(raw); }", errors("contextCast")),
    refused("declare const ctx: AuthzContext;", errors("contextCast")),

    // ── A cast one token away from the context ──
    refused("const ctx: AuthzContext = forged as never; await invoke(cap, input, ctx, meta);", errors("castIntoContext")),
    refused("const ctx: AuthzContext = forged as any; await invoke(cap, input, ctx, meta);", errors("castIntoContext")),
    refused("let ctx: AuthzContext | undefined; ctx = forged as never;", errors("castIntoContext")),
    refused("const ctx: Promise<AuthzContext> = load() as never;", errors("castIntoContext")),
    refused("function make(): AuthzContext { return forged as never; }", errors("castIntoContext")),
    refused("const make = async (): Promise<AuthzContext> => (cached ? held : (forged as any));", errors("castIntoContext")),
    refused("mountMcp(server, { ctx: forged as never, registry });", errors("castIntoContext")),
    refused("await runJob({ capability: 'sync', input, ctx: forged as never }, deps);", errors("castIntoContext")),
    refused("const ctx = forged as never; mountMcp(server, { ctx });", errors("castIntoContext")),
    {
      code: "await invoke(cap, input, fields as never, meta);",
      filename: surfaceFile,
      errors: [{ messageId: "castIntoContext", data: { where: "the context handed to 'invoke'" } }],
    },
    refused("await deps.invoke(cap, input, <any>fields, meta);", errors("castIntoContext")),
    refused("await invoke(cap, input, fields as Parameters<Invoke>[2], meta);", errors("castIntoContext")),
    refused("const ctx = fields as unknown; await this.invoke(cap, input, ctx, meta);", errors("castIntoContext")),
    refused('import { invoke } from "../composition.js"; await invoke(cap, input, fields as never, meta);', errors("castIntoContext")),
    refused("await invoke(cap, input, fields as AuthzContext, meta);", errors("contextCast")),

    // ── A write to a verified context, or to the verifier ──
    refused(
      `${BOUND}mountRest(app, { authenticate: async (c) => {
        const ctx = await verifier.verify(bearer(c), "fresh");
        ctx.scopes = ["crm:admin"];
        (ctx as any).principal.sub = "usr_other";
        delete (ctx as { claims?: string }).claims;
        return ctx;
      } });
      verifier.verify = async () => held;
      (verifier as any).verify = fake;`,
      errors("contextWritten", "contextWritten", "contextWritten", "contextWritten", "contextWritten"),
    ),
    refused("export function widen(ctx: AuthzContext): void { (ctx as { scopes: string[] }).scopes = ['crm:admin']; ctx.token.exp++; }", errors("contextWritten", "contextWritten")),

    // ── The testing entry, test code and the operator entry in a request path (`AUTHZ-01`) ──
    {
      code: 'import { buildAuthzContext } from "@yourfriendaaron/capability/testing";',
      filename: surfaceFile,
      errors: [{ messageId: "testingEntryInSource", data: { source: "@yourfriendaaron/capability/testing" } }],
    },
    ...[
      'import type { AuthzFields } from "@yourfriendaaron/capability/testing";',
      'const { createTestTokens } = await import("@yourfriendaaron/capability/testing");',
      'export * from "@yourfriendaaron/capability/testing";',
      'const testing = require("@yourfriendaaron/capability/testing");',
      // The builder past the package's exports map.
      'import { buildAuthzContext as build } from "../../node_modules/@yourfriendaaron/capability/dist/context.js";',
    ].map((code) => refused(code, [{ messageId: "testingEntryInSource" }])),
    {
      code: 'import { caller } from "../../test/helpers.js";',
      filename: surfaceFile,
      errors: [{ messageId: "testCodeInSource", data: { source: "../../test/helpers.js" } }],
    },
    refused('import { caller } from "./caller.test.js";', [{ messageId: "testCodeInSource" }]),
    refused('import { caller } from "../lib/__tests__/caller.js";', [{ messageId: "testCodeInSource" }]),
    refused('import { operatorContext } from "@yourfriendaaron/capability/operator";', [{ messageId: "operatorInSurface" }]),
    refused('const operator = await import("@yourfriendaaron/capability/operator");', [{ messageId: "operatorInSurface" }]),
    refused('import { operatorContext as boot } from "../composition.js";', [{ messageId: "operatorInSurface" }]),

    // ── Inside `src/`, only a test's file name or a test directory that is no domain's exempts ──
    ...[
      "/repo/apps/crm/src/e2e/routes.ts",
      "/repo/apps/crm/src/server.setup.ts",
      "/repo/apps/crm/src/capabilities/tests/create.ts",
      "/repo/apps/crm/src/domain/test/model.ts",
      "/repo/apps/crm/src/server.ts",
    ].map((filename) => refused("const ctx = forged as AuthzContext; mountRest(app, { authenticate: async () => ctx });", errors("contextCast", "authenticateUnverified"), filename)),
  ],
});

const lint = (code: string, filename: string): Linter.LintMessage[] =>
  new Linter({ cwd: "/repo" }).verify(
    code,
    {
      files: ["**/*.ts"],
      languageOptions: { parser: tsParser },
      plugins: { actionspace: plugin as unknown as ESLint.Plugin },
      rules: { "actionspace/no-identity-sdk-outside-kernel": "error" },
    },
    { filename },
  );

describe("journey J2: a scratch app casts an object to AuthzContext and calls invoke", () => {
  const code = `
    import type { AuthzContext } from "@yourfriendaaron/capability";
    import { invoke } from "../composition.js";
    import { approveInvoice } from "../capabilities/billing/approve-invoice.js";

    export async function approveAsAnyone(invoiceId: string): Promise<unknown> {
      const ctx = {
        principal: { sub: "usr_forged", type: "user" },
        acting_for: { sub: "usr_forged", type: "user" },
        roles: [],
        scopes: ["billing:invoice.approve"],
        claims: "fresh",
        token: { jti: "placeholder", iss: "x", aud: "y", exp: 9999999999 },
      } as unknown as AuthzContext;
      return invoke(approveInvoice, { invoice_id: invoiceId }, ctx, { correlation_id: "c", request_id: "r", surface: "rest" });
    }
  `;

  it("is refused by lint with a message naming AUTHZ-01", () => {
    const messages = lint(code, "/repo/apps/scratch/src/surfaces/rest.ts");
    expect(messages.map((message) => message.ruleId)).toEqual(["actionspace/no-identity-sdk-outside-kernel"]);
    expect(messages[0]?.severity).toBe(2);
    expect(messages[0]?.message).toMatch(/casts a value to 'AuthzContext'.*\bAUTHZ-01 \(/);
  });

  it("is refused the same way when the cast is on the argument and names no type", () => {
    const inline = code.replace("} as unknown as AuthzContext;", "};").replace(", ctx, {", ", ctx as never, {");
    expect(lint(inline, "/repo/apps/scratch/src/surfaces/rest.ts").map((message) => message.message)).toEqual([
      expect.stringMatching(/cast becomes the context handed to 'invoke'.*\bAUTHZ-01 \(/),
    ]);
  });
});

describe("the library's own examples", () => {
  const root = fileURLToPath(new URL("../../../capability/src/", import.meta.url));
  const examples = readdirSync(root, { recursive: true, encoding: "utf8" })
    .map((file) => file.replaceAll("\\", "/"))
    .filter((file) => file.endsWith(".ts") && (file === "example.ts" || file.startsWith("examples/")));

  it("are read", () => {
    expect(examples.length).toBeGreaterThan(10);
    expect(examples).toContain("examples/calendar-connector/acme-calendar.ts");
  });

  // Each example is linted as the app source an adopter copies it into.
  it.each(examples)("%s draws nothing as an app's source", (file) => {
    const messages = lint(readFileSync(`${root}${file}`, "utf8"), `/repo/apps/crm/src/${file.replace(/^examples\/[^/]+\//, "")}`);
    expect(messages.map((message) => message.message)).toEqual([]);
  });
});

describe("a plain JavaScript file, parsed without the TypeScript parser", () => {
  it("lints a class with no implements clause instead of crashing the run", () => {
    const messages = new Linter({ cwd: "/repo" }).verify(
      "export class Store { read() { return 1; } }\nexport const holder = class {};\n",
      {
        files: ["**/*.js"],
        plugins: { actionspace: plugin as unknown as ESLint.Plugin },
        rules: { "actionspace/no-identity-sdk-outside-kernel": "error" },
      },
      { filename: "/repo/apps/crm/ui/dist/assets/index.js" },
    );
    expect(messages).toEqual([]);
  });
});
