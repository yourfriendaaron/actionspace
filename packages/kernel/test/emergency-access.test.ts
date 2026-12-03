/**
 * The emergency acts, `rotate_signing_key`, `remove_all_access` and
 * `end_person_sessions`: each
 * is a person's act behind the page's own confirmation (`confirmed_by: "app"`)
 * and closed to every agent (`IDN-15d`). None is offered on the agent
 * surface or to a job, and a call an agent makes or rides is refused before
 * its handler reaches a store, with the denial audited.
 */

import { Registry, createInvoker, deriveSurfaces } from "@yourfriendaaron/capability";
import type { AuthzContext, AuthzFields, InvocationMeta } from "@yourfriendaaron/capability";
import { buildAuthzContext, memoryRuntimePorts } from "@yourfriendaaron/capability/testing";
import { afterEach, describe, expect, it } from "vitest";
import { declareKernelCapabilities } from "../src/capabilities/declare.js";
import type { SqlClient } from "../src/db-client.js";
import { resetKernelIdentity } from "../src/identity/policy.js";
import { KERNEL_SCOPES } from "../src/identity/scopes.js";
import { createClientSecretMac } from "../src/protocol/client-secret-mac.js";
import { configureFixtureIdentity } from "./identity-fixture.js";

const PERSON = "usr_01K5AAAAAAAAAAAAAAAAAAAAAA";
const AGENT = "agt_01K9AGENT0000000000000000";
const META: InvocationMeta = { correlation_id: "cor_emergency", request_id: "req_emergency", surface: "ui" };
const SCOPES = [KERNEL_SCOPES.SIGNING_KEY_ROTATE, KERNEL_SCOPES.GRANT_WRITE, KERNEL_SCOPES.GRANT_READ];

const ACTS = {
  rotate_signing_key: { expected_kid: "kid_01", compromised: true },
  remove_all_access: { user_subject: PERSON, expected_version: "0123456789abcdef" },
  end_person_sessions: { user_subject: PERSON },
} as const;

function context(fields: Partial<AuthzFields>): AuthzContext {
  return buildAuthzContext({
    principal: { sub: PERSON, type: "user" },
    acting_for: { sub: PERSON, type: "user" },
    roles: ["kernel.admin"],
    scopes: SCOPES,
    claims: "fresh",
    token: { jti: "tok_emergency", iss: "https://kernel.fixture.test", aud: "https://kernel.fixture.test", exp: 4102444800 },
    ...fields,
  }) as unknown as AuthzContext;
}

function setup() {
  configureFixtureIdentity();
  const statements: string[] = [];
  // Any statement means the handler ran: these acts are refused before one.
  const client: SqlClient = {
    query: async (text: string) => {
      statements.push(text);
      throw new Error("no store is reached");
    },
  } as unknown as SqlClient;
  const registry = new Registry();
  declareKernelCapabilities(
    {
      freeze: { isFrozen: async () => false },
      clientSecretMac: createClientSecretMac({ current: Buffer.alloc(32, 7) }),
      signingKeys: () => {
        throw new Error("no signing-key service is reached");
      },
    },
    registry,
  );
  const runtime = memoryRuntimePorts({ app: "kernel", now: () => new Date("2026-11-08T09:00:00.000Z") });
  runtime.ports.limiter = { take: async () => ({ allowed: true }) };
  const invoke = createInvoker(
    {
      ...runtime.ports,
      handles: {
        begin: async ({ domain, read_only }) => ({
          domain,
          read_only,
          handle: client,
          commit: async () => undefined,
          rollback: async () => undefined,
        }),
      },
    },
    { registry },
  );
  return { registry, invoke, statements, rows: runtime.memory.rows };
}

afterEach(() => {
  resetKernelIdentity();
});

describe("the emergency acts are a person's, behind the page's confirmation (IDN-15d)", () => {
  for (const [name, input] of Object.entries(ACTS)) {
    it(`${name} needs the user's confirmation and is offered to no agent or job`, () => {
      const { registry } = setup();
      const cap = registry.get(name)!;
      expect(cap.agent_reachable).toBe(false);
      expect(cap.confirmed_by).toBe("app");
      expect(cap.side_effects).toContain("destructive");
      expect(cap.surfaces).not.toContain("mcp");
      expect(cap.surfaces).not.toContain("job");
      const derived = deriveSurfaces(cap);
      expect(derived.mcp.offered).toBe(false);
      expect(derived.job.offered).toBe(false);
      expect(derived.ui.offered).toBe(true);
    });

    it(`${name} refuses an agent acting alone or for a person, before any store, and audits the denial`, async () => {
      const { registry, invoke, statements, rows } = setup();
      const cap = registry.get(name)!;
      const alone = context({ principal: { sub: AGENT, type: "agent" }, acting_for: { sub: AGENT, type: "agent" }, envelope_id: "env_01" });
      const riding = context({ principal: { sub: AGENT, type: "agent" }, envelope_id: "env_02" });
      for (const ctx of [alone, riding]) {
        await expect(invoke(cap, input, ctx, META)).rejects.toMatchObject({ status: 403 });
      }
      expect(statements).toEqual([]);
      const denials = rows.filter((row) => row.action === cap.audit_action);
      expect(denials).toHaveLength(2);
      expect(denials.every((row) => row.result === "denied")).toBe(true);
    });
  }
});
