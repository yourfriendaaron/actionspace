/**
 * `read_spend_policy` answers what the kernel holds (`CAP-` output schema):
 * admin home's spend panel and the spend page read it, so a stored row the
 * output schema refuses fails the whole panel. A user subject is the kernel
 * user row's text: the `usr_` + ULID rule guards a subject a caller writes, not
 * one the kernel reads back, as `list_authorization` reports its people.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Registry, createInvoker } from "@yourfriendaaron/capability";
import type { AuthzContext } from "@yourfriendaaron/capability";
import { buildAuthzContext, memoryRuntimePorts } from "@yourfriendaaron/capability/testing";
import { declareSpendPolicyCapabilities } from "../src/capabilities/spend-policy/spend-policy.js";
import { resetKernelIdentity } from "../src/identity/policy.js";
import { NOTES_APP, configureFixtureIdentity } from "./identity-fixture.js";

const NOW = new Date("2026-11-09T09:00:00Z");
const meta = { correlation_id: "cor_spend_policy", request_id: "req_spend_policy", surface: "ui" as const };

/** A subject the kernel user table holds that is not `usr_` + a canonical ULID. */
const HELD = "usr_live_a";

const admin = (): AuthzContext =>
  buildAuthzContext({
    principal: { sub: "usr_01KADM1N000000000000000000", type: "user" },
    acting_for: { sub: "usr_01KADM1N000000000000000000", type: "user" },
    roles: ["kernel.admin"],
    scopes: ["kernel:spend_policy.full_read"],
    claims: "fresh",
    token: { jti: "tok_admin", iss: "https://kernel.fixture.test", aud: "https://kernel.fixture.test", exp: 4102444800 },
  }) as unknown as AuthzContext;

/** Rows as Postgres answers the read's queries. */
function rowsFor(text: string): Record<string, unknown>[] {
  if (text.includes("spend_policy_head")) return [{ revision: 3 }];
  if (text.includes("spend_policy_default")) {
    return [
      { bucket: "background", currency: "USD", amount: "2.000000", revision: 1 },
      { bucket: "chat", currency: "USD", amount: "5.000000", revision: 1 },
    ];
  }
  if (text.includes("spend_policy_override")) {
    return [{ subject: HELD, bucket: "chat", currency: "USD", amount: "0.000000", revision: 3 }];
  }
  if (text.includes("spend_policy_sync")) return [];
  if (text.includes("kernel_user")) return [{ subject: HELD, email: "usr.live.a@example.com", display_name: null, apps: ["notes"] }];
  return [];
}

function invoker(registry: Registry) {
  const { ports } = memoryRuntimePorts({ app: "kernel", now: () => NOW });
  ports.limiter = { take: async () => ({ allowed: true }) };
  return createInvoker(
    {
      ...ports,
      handles: {
        begin: async ({ domain, read_only }) => ({
          domain,
          read_only,
          handle: { query: async (text: string) => ({ rows: rowsFor(text) }) },
          commit: async () => undefined,
          rollback: async () => undefined,
        }),
      },
    },
    { registry },
  );
}

describe("read_spend_policy", () => {
  beforeEach(() => configureFixtureIdentity({ apps: [{ ...NOTES_APP, spendPolicy: true }] }));
  afterEach(() => resetKernelIdentity());

  it("answers a held user subject and its override rather than failing its own schema", async () => {
    const registry = new Registry();
    declareSpendPolicyCapabilities({ now: () => NOW }, registry);
    const result = await invoker(registry)(registry.get("read_spend_policy")!, {}, admin(), meta);

    expect(result).toEqual({
      revision: 3,
      defaults: [
        { bucket: "background", currency: "USD", amount: "2.000000", revision: 1 },
        { bucket: "chat", currency: "USD", amount: "5.000000", revision: 1 },
      ],
      overrides: [{ subject: "usr_live_a", bucket: "chat", currency: "USD", amount: "0.000000", revision: 3 }],
      sync: [{ app: "notes", persisted_revision: null, persisted_at: null, status: "pending" }],
      users: [
        {
          subject: "usr_live_a",
          email: "usr.live.a@example.com",
          display_name: null,
          apps: ["notes"],
          effective: [
            { bucket: "background", currency: "USD", amount: "2.000000", source: "default" },
            { bucket: "chat", currency: "USD", amount: "0.000000", source: "override" },
          ],
        },
      ],
    });
  });
});

describe("the spend policy's compare-and-set writes", () => {
  beforeEach(() => configureFixtureIdentity({ apps: [{ ...NOTES_APP, spendPolicy: true }] }));
  afterEach(() => resetKernelIdentity());

  it("each declare the 409 a stale expected_revision answers", () => {
    const registry = new Registry();
    declareSpendPolicyCapabilities({ now: () => NOW }, registry);
    for (const name of ["set_spend_policy_default", "set_spend_policy_override", "clear_spend_policy_override", "erase_spend_policy"]) {
      expect(registry.get(name)?.failure_states?.map((state) => state.status), name).toContain(409);
    }
  });
});
