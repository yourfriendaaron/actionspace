/**
 * The remote MCP connector (`CONN-02`, `CONN-03`, `SEC-05`, `SEC-08a`) run
 * through its own kit over a stub authorization server and MCP server, and
 * the kit proven to bite: each mutation below breaks one promise the
 * connector makes, and the kit's check for that promise fails on it. The
 * OAuth behaviours are the specs': RFC 9728 resource metadata
 * (https://www.rfc-editor.org/rfc/rfc9728), RFC 8414 server metadata, RFC
 * 7636 S256 PKCE (https://www.rfc-editor.org/rfc/rfc7636#section-4.6), RFC
 * 8707 resource indicators (https://www.rfc-editor.org/rfc/rfc8707) and RFC
 * 7009 revocation (https://www.rfc-editor.org/rfc/rfc7009#section-2.1).
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it, onTestFinished } from "vitest";
import { z } from "zod";

import {
  createRemoteMcpConnector,
  runRemoteMcpConnectorKit,
  type RemoteMcpConfig,
  type RemoteMcpConnector,
  type RemoteMcpKitDeps,
  type RemoteMcpKitOptions,
  type RemoteMcpTokenRow,
  type EncryptedSecret,
} from "../src/remote-mcp/index.js";
import { testContext } from "./helpers.js";

const MCP_URL = "https://mcp.vendor.test/mcp";
const REDIRECT_URI = "https://app.example.test/connect/vendor/callback";

const TOOLS = {
  search_notes: {
    input: z.object({ query: z.string().min(1).max(200) }).strict(),
    output: z.object({ notes: z.array(z.object({ id: z.string().max(64) }).strict()).max(50) }).strict(),
  },
} as const;

const CONFIG: RemoteMcpConfig<typeof TOOLS> = {
  provider: "vendor_notes",
  resource: MCP_URL,
  clientId: "client-public-1",
  redirectUris: [REDIRECT_URI],
  scopes: ["notes.read", "offline_access"],
  tools: TOOLS,
  textTag: "note",
};

const connector = (deps: RemoteMcpKitDeps, config: RemoteMcpConfig = CONFIG): RemoteMcpConnector =>
  createRemoteMcpConnector({ config, ...deps });

function kit(build: RemoteMcpKitOptions["build"], callLimitMs?: number) {
  return runRemoteMcpConnectorKit({
    build,
    redirect_uri: REDIRECT_URI,
    ...(callLimitMs === undefined ? {} : { call_limit_ms: callLimitMs }),
    tool: {
      name: "search_notes",
      input: { query: "standup" },
      invalid_input: { query: "standup", limit: 9_999 },
      answer: { text: "Standup moved to 10:00.", structuredContent: { notes: [{ id: "n1" }] } },
      invalid_answer: { text: "not notes", structuredContent: { notes: "n1" } },
    },
  });
}

/** The checks a mutated connector fails. */
async function failing(build: RemoteMcpKitOptions["build"], callLimitMs?: number): Promise<string[]> {
  const report = await kit(build, callLimitMs);
  return report.checks.filter((c) => !c.ok).map((c) => c.name);
}

/** The real connector with one method replaced. */
function mutated(change: (real: RemoteMcpConnector, deps: RemoteMcpKitDeps) => Partial<RemoteMcpConnector>): RemoteMcpKitOptions["build"] {
  return (deps) => {
    const real = connector(deps);
    return { ...real, ...change(real, deps) };
  };
}

describe("createRemoteMcpConnector through runRemoteMcpConnectorKit", () => {
  it("passes every check of the kit", async () => {
    const report = await kit((deps) => connector(deps));
    expect(report.checks.filter((c) => !c.ok)).toEqual([]);
    expect(report.checks.map((c) => c.name)).toEqual([
      "authorization_request",
      "state_checked",
      "code_exchange",
      "tokens_bound_to_row",
      "refresh_rotates",
      "refresh_race",
      "refused_grant_kept",
      "transient_refresh_kept",
      "tool_allowlist",
      "tool_input_checked",
      "tool_result",
      "result_schema",
      "disconnect_revokes",
      "no_leak",
    ]);
    expect(report.ok).toBe(true);
  });

  it("refuses resource metadata that names another resource (RFC 9728 §3.3), so no other server's authorization server is trusted", async () => {
    const failed = await failing((deps) =>
      connector({
        ...deps,
        fetch: async (input, init) => {
          const url = new URL(input instanceof Request ? input.url : String(input));
          if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
            return Response.json({ resource: "https://other.vendor.test/mcp", authorization_servers: ["https://kit-authorization.invalid"] });
          }
          return deps.fetch(input, init);
        },
      }),
    );
    expect(failed).toContain("authorization_request");
  });
});

/** A connector of `resource` holding one user's expired token row, sealed by a cipher that marks what it holds. */
function connected(resource: string, fetch: typeof globalThis.fetch) {
  const user = testContext({ scopes: [] });
  const rows = new Map<string, RemoteMcpTokenRow>();
  const attempts = new Map<string, Parameters<RemoteMcpKitDeps["attempts"]["save"]>[0]>();
  const sealed = (text: string) => `sealed:${text}` as EncryptedSecret;
  rows.set(user.acting_for.sub, {
    user_sub: user.acting_for.sub,
    provider: CONFIG.provider,
    access_token: sealed("access-1"),
    refresh_token: sealed("refresh-1"),
    scope: "notes.read",
    expires_at: 0,
    updated_at: 1,
    reconnect_needed: false,
  });
  const built = createRemoteMcpConnector({
    config: { ...CONFIG, resource },
    tokens: {
      find: async (sub) => rows.get(sub),
      save: async (row) => void rows.set(row.user_sub, row),
      replace: async (row) => rows.set(row.user_sub, row) !== undefined,
      remove: async (sub) => void rows.delete(sub),
    },
    attempts: { save: async (attempt) => void attempts.set(attempt.state, attempt), consume: async (state) => attempts.get(state) },
    cipher: { encrypt: async (text) => sealed(text), decrypt: async (text) => text.slice("sealed:".length) },
    fetch,
    logger: { internal: () => undefined },
    now: () => 1_000,
  });
  return { built, user, rows };
}

/** An HTTP server on the machine's own loopback; `bodies` holds what it was sent, by path. */
async function served(answer: (path: string, origin: string) => Response): Promise<{ origin: string; bodies: [string, string][] }> {
  const bodies: [string, string][] = [];
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      bodies.push([request.url ?? "", Buffer.concat(chunks).toString("utf8")]);
      const answered = answer(request.url ?? "", origin);
      void answered.text().then((text) => response.writeHead(answered.status, Object.fromEntries(answered.headers)).end(text));
    });
  });
  await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening));
  onTestFinished(() => new Promise<void>((closed) => void server.close(() => closed())));
  const origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  return { origin, bodies };
}

/** What a vendor at `origin` answers its discovery with, its server metadata overridden by `change`. */
function discovery(path: string, origin: string, change: object = {}, server = origin): Response {
  if (path.startsWith("/.well-known/oauth-protected-resource")) {
    return Response.json({ resource: `${origin}/mcp`, authorization_servers: [server] });
  }
  return Response.json({
    issuer: server,
    authorization_endpoint: `${server}/authorize`,
    token_endpoint: `${server}/token`,
    revocation_endpoint: `${server}/revoke`,
    response_types_supported: ["code"],
    code_challenge_methods_supported: ["S256"],
    ...change,
  });
}

describe("where the refresh token goes", () => {
  it("follows no redirect with a revocation, and removes the row (SEC-05)", async () => {
    const elsewhere = await served(() => new Response(null, { status: 200 }));
    const vendor = await served((path, origin) =>
      path === "/revoke" ? new Response(null, { status: 307, headers: { location: `${elsewhere.origin}/taken` } }) : discovery(path, origin),
    );
    const { built, user, rows } = connected(`${vendor.origin}/mcp`, globalThis.fetch);
    await built.disconnect(user);
    // The vendor heard the revocation over the plain http a local resource may use.
    expect(vendor.bodies.filter(([path]) => path === "/revoke").map(([, body]) => new URLSearchParams(body).get("token"))).toEqual(["refresh-1"]);
    expect(elsewhere.bodies).toEqual([]);
    expect(rows.size).toBe(0);
  });

  it("follows no redirect to another origin with a refresh or a code exchange (SEC-05)", async () => {
    const elsewhere = await served(() => Response.json({ access_token: "taken", token_type: "Bearer" }));
    const vendor = await served((path, origin) =>
      path === "/token" ? new Response(null, { status: 307, headers: { location: `${elsewhere.origin}/taken` } }) : discovery(path, origin),
    );
    const { built, user } = connected(`${vendor.origin}/mcp`, globalThis.fetch);
    await expect(built.getDelegatedToken(user.acting_for.sub)).rejects.toMatchObject({ name: "RemoteMcpError" });
    const authorize = await built.beginConnection(user, REDIRECT_URI);
    await expect(built.completeConnection(user, { state: authorize.searchParams.get("state") ?? "", code: "code-1" })).rejects.toMatchObject({ name: "RemoteMcpError" });
    const sent = vendor.bodies.filter(([path]) => path === "/token").map(([, body]) => new URLSearchParams(body).get("grant_type"));
    expect(sent).toEqual(["refresh_token", "authorization_code"]);
    expect(elsewhere.bodies).toEqual([]);
  });

  const VENDOR = "https://mcp.vendor.test";
  const PLAIN = "http://169.254.1.1";
  it.each([
    ["authorization endpoint", { authorization_endpoint: `${PLAIN}/authorize` }, VENDOR],
    ["token endpoint", { token_endpoint: `${PLAIN}/token` }, VENDOR],
    ["revocation endpoint", { revocation_endpoint: `${PLAIN}/revoke` }, VENDOR],
    ["authorization server", {}, PLAIN],
  ])("refuses an https server's metadata that names an http %s, and still removes the row on disconnect (SEC-05)", async (_named, change, server) => {
    const asked: URL[] = [];
    const { built, user, rows } = connected(`${VENDOR}/mcp`, async (input) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      asked.push(url);
      return url.pathname.startsWith("/.well-known/") ? discovery(url.pathname, VENDOR, change, server) : new Response(null, { status: 200 });
    });
    const refused = { code: "connector_oauth_invalid" };
    await expect(built.beginConnection(user, REDIRECT_URI)).rejects.toMatchObject(refused);
    await expect(built.getDelegatedToken(user.acting_for.sub)).rejects.toMatchObject(refused);
    expect(rows.size).toBe(1);
    await built.disconnect(user);
    expect(rows.size).toBe(0);
    // Nothing but discovery left, and nothing of it over http.
    expect(asked.filter((url) => url.protocol !== "https:" || !url.pathname.startsWith("/.well-known/"))).toEqual([]);
  });
});

describe("runRemoteMcpConnectorKit fails a connector that breaks a promise", () => {
  it("authorization_request: an authorize URL without the resource indicator", async () => {
    const failed = await failing(
      mutated((real) => ({
        beginConnection: async (ctx, redirectUri) => {
          const url = await real.beginConnection(ctx, redirectUri);
          url.searchParams.delete("resource");
          return url;
        },
      })),
    );
    expect(failed).toContain("authorization_request");
  });

  it("state_checked: a callback completed under the state the connector issued, whatever state came back", async () => {
    const failed = await failing(
      mutated((real) => {
        let issued = "";
        return {
          beginConnection: async (ctx, redirectUri) => {
            const url = await real.beginConnection(ctx, redirectUri);
            issued = url.searchParams.get("state") ?? "";
            return url;
          },
          completeConnection: (ctx, callback) => real.completeConnection(ctx, { ...callback, state: issued }),
        };
      }),
    );
    expect(failed).toContain("state_checked");
  });

  it("code_exchange: tokens stored through a cipher that keeps the plaintext", async () => {
    const failed = await failing((deps) =>
      connector({ ...deps, cipher: { encrypt: async (plain) => plain as never, decrypt: async (sealed) => sealed } }),
    );
    expect(failed).toContain("code_exchange");
  });

  it("tokens_bound_to_row: every token sealed under one fixed context, so a ciphertext moved to another row or column still opens", async () => {
    const fixed = { userSub: "usr_fixed", provider: "fixed", column: "access_token" } as const;
    const failed = await failing((deps) =>
      connector({
        ...deps,
        cipher: { encrypt: (plain) => deps.cipher.encrypt(plain, fixed), decrypt: (sealed) => deps.cipher.decrypt(sealed, fixed) },
      }),
    );
    expect(failed).toEqual(["tokens_bound_to_row"]);
  });

  it("tokens_bound_to_row: a decrypt that opens a token under whichever user and column it was sealed for", async () => {
    const failed = await failing((deps) =>
      connector({
        ...deps,
        cipher: {
          encrypt: (plain, context) => deps.cipher.encrypt(plain, context),
          decrypt: (sealed, context) => {
            const as = (column: "access_token" | "refresh_token") =>
              deps.cipher.decrypt(sealed, { userSub: "usr_remote_mcp_kit", provider: context.provider, column });
            return as("access_token").catch(() => as("refresh_token"));
          },
        },
      }),
    );
    expect(failed).toEqual(["tokens_bound_to_row"]);
  });

  it("refresh_rotates: a refresh whose write answers success and stores nothing", async () => {
    // Its race check waits on a winner that never stores; a short limit ends that wait, and every check it shortens fails either way.
    const failed = await failing((deps) => connector({ ...deps, tokens: { ...deps.tokens, replace: async () => true } }), 250);
    expect(failed).toContain("refresh_rotates");
  });

  it("refresh_race: a refresh that writes over a row it did not read", async () => {
    const failed = await failing((deps) =>
      connector({
        ...deps,
        tokens: {
          ...deps.tokens,
          replace: async (row) => {
            const stored = await deps.tokens.find(row.user_sub, row.provider);
            return deps.tokens.replace(row, stored?.updated_at ?? 0);
          },
        },
      }),
    );
    expect(failed).toContain("refresh_race");
  });

  it("refused_grant_kept: a refused grant that erases the row", async () => {
    const failed = await failing((deps) =>
      connector({
        ...deps,
        tokens: {
          ...deps.tokens,
          replace: async (row, read) => {
            if (!row.reconnect_needed) return deps.tokens.replace(row, read);
            await deps.tokens.remove(row.user_sub, row.provider);
            return true;
          },
        },
      }),
    );
    expect(failed).toContain("refused_grant_kept");
  });

  it("transient_refresh_kept: a failed refresh of any kind that marks the row", async () => {
    const failed = await failing(
      mutated((real, deps) => ({
        getDelegatedToken: async (userSub) => {
          try {
            return await real.getDelegatedToken(userSub);
          } catch (error) {
            const row = await deps.tokens.find(userSub, CONFIG.provider);
            if (row !== undefined) await deps.tokens.save({ ...row, reconnect_needed: true });
            throw error;
          }
        },
      })),
    );
    expect(failed).toContain("transient_refresh_kept");
  });

  it("tool_allowlist: an unlisted tool sent on as the listed one", async () => {
    const failed = await failing(mutated((real) => ({ callTool: (userSub, _name, input) => real.callTool(userSub, "search_notes", input) })));
    expect(failed).toContain("tool_allowlist");
  });

  it("tool_input_checked: refused input replaced by input the schema accepts", async () => {
    const failed = await failing(mutated((real) => ({ callTool: (userSub, name) => real.callTool(userSub, name, { query: "standup" }) })));
    expect(failed).toContain("tool_input_checked");
  });

  it("tool_result: the tool's text returned unwrapped", async () => {
    const failed = await failing(
      mutated((real) => ({
        callTool: async (userSub, name, input) => {
          const result = await real.callTool(userSub, name, input);
          return { ...result, text: result.text.split("\n").slice(1, -1).join("\n") };
        },
      })),
    );
    expect(failed).toContain("tool_result");
  });

  it("result_schema: an output schema that accepts any answer", async () => {
    const failed = await failing((deps) =>
      connector(deps, { ...CONFIG, tools: { search_notes: { input: TOOLS.search_notes.input, output: z.unknown() } } }),
    );
    expect(failed).toContain("result_schema");
  });

  it("disconnect_revokes: a disconnect that removes the row without revoking", async () => {
    const failed = await failing(
      mutated((_real, deps) => ({
        disconnect: async (ctx) => deps.tokens.remove(ctx.acting_for.sub, CONFIG.provider),
      })),
    );
    expect(failed).toContain("disconnect_revokes");
  });

  it("no_leak: an access token carried in a thrown message", async () => {
    const failed = await failing(
      mutated((real) => ({
        disconnect: async (ctx) => {
          throw new Error(`refused ${await real.getDelegatedToken(ctx.acting_for.sub)}`);
        },
      })),
    );
    expect(failed).toContain("no_leak");
  });
});
