/**
 * The kernel stores read a column the same way whichever shape the driver
 * returns: a `timestamptz` as a `Date` passed through or a string parsed, a
 * null as absent, and a nullable text column as its string.
 */

import { describe, expect, it } from "vitest";
import type { SqlClient } from "../src/db-client.js";
import { createMandateStore } from "../src/db/agents/mandates.js";
import { createAgentStore } from "../src/db/agents/store.js";
import { createAccessStore } from "../src/db/identity/access.js";
import { createDisplayStore } from "../src/db/identity/displays.js";
import { createGrantStore } from "../src/db/identity/grants.js";
import { createServicePrincipalStore } from "../src/db/identity/protocol.js";
import { createKernelUserStore } from "../src/db/identity/users.js";
import { createInboxStore } from "../src/db/inbox/inbox.js";
import { createSpendPolicyStore } from "../src/db/policy/policy.js";

const ISO = "2026-03-04T05:06:07.000Z";
const AT = new Date("2026-01-02T03:04:05.000Z");

function returning(row: Record<string, unknown>): SqlClient {
  return { query: async () => ({ rows: [row] }) };
}

describe("kernel column reads", () => {
  it("users: a timestamp as a Date, passed through or parsed", async () => {
    expect(await createKernelUserStore(returning({ sessions_ended_at: AT })).endSessions("usr_1", AT)).toBe(AT);
    expect(await createKernelUserStore(returning({ sessions_ended_at: ISO })).endSessions("usr_1", AT)).toEqual(new Date(ISO));
  });

  it("grants: a string timestamp parsed", async () => {
    const app = await createGrantStore(returning({ id: "app_1", created_at: ISO, redirect_uris: [] })).findAppByName("crm");
    expect(app?.createdAt).toEqual(new Date(ISO));
  });

  it("access: nullable text and timestamps", async () => {
    const [mark] = await createAccessStore(
      returning({ subject: "usr_1", app_name: "crm", removed_by: 42, removed_by_label: null, removed_at: ISO, dismissed_at: null }),
    ).listMarks(undefined);
    expect(mark).toEqual({ subject: "usr_1", appName: "crm", removedBy: "42", removedByLabel: undefined, removedAt: new Date(ISO), dismissedAt: undefined });
  });

  it("displays: a Date kept, null absent, a string parsed", async () => {
    const display = await createDisplayStore(returning({ created_at: AT, suspended_at: null, revoked_at: ISO })).findDisplay("dsp_1");
    expect(display?.createdAt).toBe(AT);
    expect(display?.suspendedAt).toBeUndefined();
    expect(display?.revokedAt).toEqual(new Date(ISO));
  });

  it("protocol: nullable text and timestamps", async () => {
    const principal = await createServicePrincipalStore(
      returning({ id: "svc_1", name: "n", scopes: [], client_secret_hash: null, client_secret_mac: 7, revoked_at: undefined, suspended_at: ISO }),
    ).findById("svc_1");
    expect(principal).toMatchObject({ clientSecretHash: undefined, clientSecretMac: "7", revokedAt: undefined, suspendedAt: new Date(ISO) });
  });

  it("agents: nullable text and timestamps", async () => {
    const envelope = await createAgentStore(
      returning({
        id: "env_1",
        capabilities: [],
        read_set: {},
        request_id: null,
        mandate_id: "mdt_1",
        parent_envelope_id: undefined,
        expires_at: ISO,
        created_at: AT,
        revoked_at: null,
        revoked_reason: null,
      }),
    ).findEnvelope("env_1");
    expect(envelope).toMatchObject({ requestId: undefined, mandateId: "mdt_1", parentEnvelopeId: undefined, expiresAt: new Date(ISO), revokedAt: undefined });
    expect(envelope?.createdAt).toBe(AT);
  });

  it("mandates: nullable text and timestamps", async () => {
    const mandate = await createMandateStore(
      returning({ agent_ids: [], grant: "{}", predecessor_id: null, revoked_by: 3, not_before: ISO, not_after: AT, signed_at: ISO, revoked_at: null }),
    ).find("mdt_1");
    expect(mandate).toMatchObject({ predecessorId: undefined, revokedBy: "3", notBefore: new Date(ISO), signedAt: new Date(ISO), revokedAt: undefined });
    expect(mandate?.notAfter).toBe(AT);
  });

  it("inbox: nullable text and timestamps", async () => {
    const challenge = await createInboxStore(returning({ issued_at: ISO, expires_at: AT, spent_at: null, spent_by: 9, void_at: ISO })).findChallenge("chl_1");
    expect(challenge).toMatchObject({ issuedAt: new Date(ISO), spentAt: undefined, spentBy: "9", voidAt: new Date(ISO) });
    expect(challenge?.expiresAt).toBe(AT);
  });

  it("policy: nullable text", async () => {
    const users = await createSpendPolicyStore(returning({ subject: "usr_1", email: "a@b", display_name: null, apps: [] })).eligibleUsers(["crm"]);
    expect(users).toEqual([{ subject: "usr_1", email: "a@b", displayName: undefined, apps: [] }]);
  });
});
