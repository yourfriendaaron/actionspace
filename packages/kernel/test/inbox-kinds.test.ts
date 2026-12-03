/**
 * The contact inbox kinds (`0018_inbox_contact_kinds.sql`): an app posts an
 * `undelivered_message` or `unmatched_inbound` item through `post_inbox_item`
 * as a pointer to its own row by id, carrying no payload hash, handoff record,
 * contact address or message body; any other new kind is refused by the
 * capability's input and by `ck_inbox_item_kind`, whose newest definition
 * names exactly the kinds the kernel holds.
 */

import { readFileSync, readdirSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Registry, createInvoker } from "@yourfriendaaron/capability";
import type { AuthzContext } from "@yourfriendaaron/capability";
import { buildAuthzContext, memoryRuntimePorts } from "@yourfriendaaron/capability/testing";
import { declareInboxCapabilities } from "../src/capabilities/inbox/inbox.js";
import { KERNEL_MIGRATIONS_DIR } from "../src/commands/migrate.js";
import { CONTACT_INBOX_KINDS, INBOX_NAMES, postInboxItem } from "../src/domain/inbox.js";
import type { CloudAgentDirectory, KernelInboxItemPost } from "../src/domain/inbox.js";
import { resetKernelIdentity } from "../src/identity/policy.js";
import { KERNEL_SCOPES } from "../src/identity/scopes.js";
import { memoryKernelInbox } from "./agent-fixture.js";
import type { MemoryKernelInbox } from "./agent-fixture.js";
import { ISSUER, configureFixtureIdentity } from "./identity-fixture.js";

const COORDINATOR = "usr_01K9C00RD1NAT0R000000000";
const SERVICE = "svc_01K9N0TESSERV1CE000000000";
const NOW = new Date("2026-11-03T09:00:00.000Z");
/** A contact address and a message body: neither may reach the kernel's item. */
const ADDRESS = "+15550000001";
const BODY = "The boiler is leaking again.";

const DIRECTORY: CloudAgentDirectory = {
  isCloudAgent: async () => false,
  sponsorOf: async () => undefined,
  requestedBy: async () => false,
};

function inbox(): MemoryKernelInbox {
  const store = memoryKernelInbox([COORDINATOR]);
  return Object.assign(store, { boundAppOf: async (serviceId: string) => (serviceId === SERVICE ? "notes" : undefined) });
}

function contactItem(kind: KernelInboxItemPost["kind"], overrides: Partial<KernelInboxItemPost> = {}): KernelInboxItemPost {
  return {
    kind,
    app: "notes",
    ref_id: `cmsg_${kind}`,
    rendered: kind === "undelivered_message" ? "A message to a contact was not delivered." : "A message arrived from a sender who is not a contact.",
    recipient_sub: COORDINATOR,
    deadline: new Date(NOW.getTime() + 7 * 86_400_000),
    correlation_id: "cor_contact_01",
    ...overrides,
  };
}

function serviceContext(): AuthzContext {
  return buildAuthzContext({
    principal: { sub: SERVICE, type: "service" },
    acting_for: { sub: SERVICE, type: "service" },
    roles: [],
    scopes: [KERNEL_SCOPES.INBOX_POST, KERNEL_SCOPES.INBOX_READ],
    claims: "fresh",
    token: { jti: "tok_kinds_01", iss: ISSUER, aud: ISSUER, exp: 4102444800 },
  }) as unknown as AuthzContext;
}

/** The kinds the newest migration's `ck_inbox_item_kind` admits. */
function checkedKinds(): string[] {
  const files = readdirSync(KERNEL_MIGRATIONS_DIR).filter((name) => /^\d{4}_.*\.sql$/.test(name)).sort();
  let kinds: string[] = [];
  for (const file of files) {
    const sql = readFileSync(new URL(file, KERNEL_MIGRATIONS_DIR), "utf8");
    const check = /CONSTRAINT ck_inbox_item_kind CHECK \(\s*kind IN \(([^)]*)\)/.exec(sql);
    if (check !== null) kinds = [...check[1]!.matchAll(/'([a-z_]+)'/g)].map((match) => match[1]!);
  }
  return kinds.sort();
}

beforeEach(() => configureFixtureIdentity());
afterEach(() => resetKernelIdentity());

describe("the contact inbox kinds", () => {
  it.each(CONTACT_INBOX_KINDS)("accepts %s as a pointer to the app's row by id, with no address or body", async (kind) => {
    const store = inbox();
    const { inbox_item_id } = await postInboxItem(store, DIRECTORY, { serviceId: SERVICE, item: contactItem(kind), now: NOW });
    const held = store.items.get(inbox_item_id);
    expect(held).toMatchObject({ kind, app: "notes", refId: `cmsg_${kind}`, recipientSub: COORDINATOR, status: "open" });
    expect(held?.payloadHash).toBeUndefined();
    expect(held?.handoff).toBeUndefined();
    expect(JSON.stringify(held)).not.toContain(ADDRESS);
    expect(JSON.stringify(held)).not.toContain(BODY);
    // A repeat of (app, kind, ref_id) is the same item.
    const again = await postInboxItem(store, DIRECTORY, { serviceId: SERVICE, item: contactItem(kind), now: NOW });
    expect(again.inbox_item_id).toBe(inbox_item_id);
    expect(store.items.size).toBe(1);
  });

  it.each(CONTACT_INBOX_KINDS)("refuses %s carrying a handoff record or a payload hash, before any write", async (kind) => {
    const store = inbox();
    const handoff = { ask: BODY, collected: ADDRESS, found: "-", why_stopped: "-", recommended_step: "-" };
    await expect(
      postInboxItem(store, DIRECTORY, { serviceId: SERVICE, item: contactItem(kind, { handoff }), now: NOW }),
    ).rejects.toMatchObject({ code: "invalid_input", issues: [{ path: "handoff", code: "not_allowed" }] });
    await expect(
      postInboxItem(store, DIRECTORY, { serviceId: SERVICE, item: contactItem(kind, { payload_hash: "a".repeat(64) }), now: NOW }),
    ).rejects.toMatchObject({ code: "invalid_input", issues: [{ path: "payload_hash", code: "not_allowed" }] });
    expect(store.items.size).toBe(0);
  });

  it("posts both kinds through post_inbox_item and refuses any other new kind at its input", async () => {
    const store = inbox();
    const registry = new Registry();
    declareInboxCapabilities({ directory: DIRECTORY, store: () => store, now: () => NOW }, registry);
    const runtime = memoryRuntimePorts({ app: "kernel", now: () => NOW });
    const invoke = createInvoker({
      ...runtime.ports,
      handles: { begin: async ({ domain, read_only }) => ({ domain, read_only, handle: {}, commit: async () => undefined, rollback: async () => undefined }) },
    });
    const post = registry.get(INBOX_NAMES.post_capability)!;
    const meta = { correlation_id: "cor_kinds", request_id: "req_kinds", surface: "rest" as const };
    for (const kind of CONTACT_INBOX_KINDS) {
      const input = { ...contactItem(kind), deadline: contactItem(kind).deadline.toISOString() };
      const posted = (await invoke(post, input, serviceContext(), meta)) as { inbox_item_id: string };
      expect(store.items.get(posted.inbox_item_id)?.kind).toBe(kind);
    }
    for (const kind of ["contact_message", "inbound_message", "undelivered"]) {
      const input = { ...contactItem("undelivered_message"), kind, ref_id: `cmsg_${kind}`, deadline: NOW.toISOString() };
      await expect(invoke(post, input, serviceContext(), meta)).rejects.toMatchObject({ code: "invalid_input" });
    }
    expect(store.items.size).toBe(2);
  });

  it("admits in ck_inbox_item_kind exactly the kinds the list capability answers", () => {
    const registry = new Registry();
    declareInboxCapabilities({ directory: DIRECTORY }, registry);
    const output = registry.get(INBOX_NAMES.list_capability) as unknown as {
      output: { shape: { items: { element: { shape: { kind: { options: string[] } } } } } };
    };
    const answered = [...output.output.shape.items.element.shape.kind.options].sort();
    expect(checkedKinds()).toEqual(answered);
    expect(checkedKinds()).toEqual(expect.arrayContaining([...CONTACT_INBOX_KINDS]));
  });
});
