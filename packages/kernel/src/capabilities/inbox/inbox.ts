/**
 * The inbox capabilities (as-fsy.6, `domain/inbox.ts`):
 *
 * - `post_inbox_item`: an app's service principal posts a staged act for its
 *   confirmer, a handoff, a question, a held effect, or a contact message
 *   it could not deliver or an inbound one from no recorded contact (each a
 *   pointer to the app's row, with no address or body). The app comes from
 *   the caller's binding (`kernel.service_app_binding`), never the input; an
 *   `act`-bearing token, a person and an agent are refused. The `kernel.inbox`
 *   effects provider (`@yourfriendaaron/capability` `withInboxEffects`) is
 *   the one caller.
 * - `list_inbox_items`: the signed-in person's own inbox, newest first. The
 *   person is the token's subject, never an input (`AUTHZ-` own-records).
 *
 * No capability confirms, refuses or answers an item: a confirmation reaches
 * the kernel only through its inbox page and a step-up
 * (`domain/confirmations.ts`), so no token, an agent's or any MCP client's,
 * reaches one. Neither capability is on the agent surface.
 *
 * SECURITY: `rendered` is the app's text for a person; it is never logged or
 * audited (`SEC-05`), and the page renders it as text.
 */

import { z } from "zod";
import { NotFound, isDelegated, listInput, listOutput, resourceTypes } from "@yourfriendaaron/capability";
import type { Registry } from "@yourfriendaaron/capability";
import { KERNEL_SCOPES } from "../../identity/scopes.js";
import { CONTACT_INBOX_KINDS, INBOX_NAMES, MONEY_INBOX_KINDS, appLabelOf, createInboxStore, listInbox, postInboxItem } from "../../domain/inbox.js";
import type { CloudAgentDirectory, InboxItemRow, InboxStore } from "../../domain/inbox.js";
import type { SqlClient } from "../../db-client.js";
import { unitOf } from "../unit.js";

const inboxResources = resourceTypes("kernel", "inbox_item");

const subject = z.string().min(1).max(128);
const text = (max: number) => z.string().min(1).max(max);

const handoffRecord = z.strictObject({
  ask: text(4000),
  collected: text(4000),
  found: text(4000),
  why_stopped: text(2000),
  recommended_step: text(2000),
});

const inboxItem = z.strictObject({
  inbox_item_id: z.string(),
  kind: z.enum(["staged_act", "handoff", "question", "held_effect", "mandate_review", "mandate_digest", "reconcile_unresolved", ...CONTACT_INBOX_KINDS, ...MONEY_INBOX_KINDS]),
  app: z.string(),
  app_label: z.string(),
  rendered: z.string(),
  status: z.enum(["open", "confirmed", "refused", "lapsed"]),
  deadline: z.string(),
  /** When a staged act's challenge ends, capping the deadline at 24 h from the first post. */
  lapses_at: z.string().nullable(),
  posted_at: z.string(),
  handoff: handoffRecord.nullable(),
});

function itemView(item: InboxItemRow): z.infer<typeof inboxItem> {
  return {
    inbox_item_id: item.id,
    kind: item.kind,
    app: item.app,
    app_label: appLabelOf(item.app),
    rendered: item.rendered,
    status: item.status,
    deadline: item.deadline.toISOString(),
    lapses_at: item.lapsesAt?.toISOString() ?? null,
    posted_at: item.postedAt.toISOString(),
    handoff: item.handoff ?? null,
  };
}

export interface InboxCapabilityDeps {
  /** What the kernel knows of cloud agents; a confirmer is never one. */
  directory: CloudAgentDirectory;
  /** The store on the invocation's unit; the PostgreSQL store when absent. */
  store?: (unit: SqlClient) => InboxStore;
  now?: () => Date;
}

export function declareInboxCapabilities(deps: InboxCapabilityDeps, registry: Registry): void {
  const now = () => (deps.now ?? (() => new Date()))();
  const storeOf = deps.store ?? createInboxStore;

  registry.define({
    name: "post_inbox_item",
    title: "Post an inbox item",
    summary:
      "Post a staged act for its confirmer, a handoff, a question, a held effect, an undelivered contact message or an inbound message from an unknown sender to a person's inbox, as a pointer to the calling app's own record; a repeat changes nothing, and a staged act reposted with another payload voids its earlier challenge.",
    required_scope: KERNEL_SCOPES.INBOX_POST,
    audit_action: "kernel.post_inbox_item",
    side_effects: ["write", "idempotent"],
    confirmed_by: "none",
    // The rendered change is the app's business text for one person.
    data_class: "confidential",
    resource_type: inboxResources.inbox_item,
    resource_id: ({ output }) => output.inbox_item_id,
    concurrency: {
      none: true,
      reason: "the insert is idempotent on (app, kind, ref_id), and a repost replaces an open item's payload in one conditional update",
    },
    surfaces: ["rest"],
    rest: { method: "POST", path: "/v1/inbox/items", success: 201 },
    failure_states: [
      {
        code: "invalid_input",
        status: 422,
        when: "A staged act misses a field it must carry, or its deadline is at or before the post; or a contact item carries a payload hash or handoff record.",
      },
      {
        code: "not_found",
        status: 404,
        when: "The caller is a delegated token or not a service principal, or the recipient is not a person the kernel holds.",
      },
      {
        code: "forbidden",
        status: 403,
        when: "The calling service is not bound to the item's app, or the confirmer may not confirm: a cloud agent, no person, without the declared role, or the requester under four-eyes; or the named requester holds no request record or active mandate with the agent.",
      },
    ],
    input: z.strictObject({
      kind: z.enum(["staged_act", "handoff", "question", "held_effect", "reconcile_unresolved", ...CONTACT_INBOX_KINDS, ...MONEY_INBOX_KINDS]),
      app: z.string().min(1).max(64),
      ref_id: z.string().min(1).max(128).regex(/^[\x21-\x7e]+$/, "a ref id is printable ASCII with no whitespace"),
      payload_hash: z.string().max(64).regex(/^[0-9a-f]{64}$/).optional(),
      rendered: text(4000),
      recipient_sub: subject,
      deadline: z.iso.datetime().max(40),
      handoff: handoffRecord.optional(),
      agent_sub: subject.optional(),
      requester_sub: subject.optional(),
      capability: z.string().min(1).max(128).regex(/^[\x21-\x7e]+$/, "a capability name is printable ASCII with no whitespace").optional(),
      correlation_id: z.string().min(1).max(128).regex(/^[\x21-\x7e]+$/, "a correlation id is printable ASCII with no whitespace"),
      path: z.enum(["on_request", "mandated", "own_account", "mitigation"]).optional(),
    }),
    output: z.strictObject({ inbox_item_id: z.string() }),
    handler: async (input, ctx) => {
      if (isDelegated(ctx) || ctx.principal.type !== "service") throw new NotFound("kernel.inbox_item");
      const store = storeOf(unitOf(ctx, INBOX_NAMES.post_capability));
      return postInboxItem(store, deps.directory, {
        serviceId: ctx.principal.sub,
        item: {
          kind: input.kind,
          app: input.app,
          ref_id: input.ref_id,
          rendered: input.rendered,
          recipient_sub: input.recipient_sub,
          deadline: new Date(input.deadline),
          correlation_id: input.correlation_id,
          ...(input.payload_hash === undefined ? {} : { payload_hash: input.payload_hash }),
          ...(input.handoff === undefined ? {} : { handoff: input.handoff }),
          ...(input.agent_sub === undefined ? {} : { agent_sub: input.agent_sub }),
          ...(input.requester_sub === undefined ? {} : { requester_sub: input.requester_sub }),
          ...(input.capability === undefined ? {} : { capability: input.capability }),
          ...(input.path === undefined ? {} : { path: input.path }),
        },
        now: now(),
      });
    },
  });

  registry.define({
    name: "list_inbox_items",
    title: "List my inbox",
    summary:
      "List the staged acts, handoffs, questions and held effects addressed to the signed-in person, newest first, each with its app, what it changes or asks, its deadline and whether it is still open.",
    required_scope: KERNEL_SCOPES.INBOX_READ,
    audit_action: "kernel.list_inbox_items",
    side_effects: ["read"],
    confirmed_by: "none",
    data_class: "confidential",
    resource_type: inboxResources.inbox_item,
    surfaces: ["rest", "ui"],
    rest: { method: "GET", path: "/v1/inbox/items" },
    failure_states: [
      {
        code: "not_found",
        status: 404,
        when: "The caller is not a person acting for themself: a person's inbox is read only by that person.",
      },
    ],
    input: listInput(),
    output: listOutput(inboxItem),
    handler: async (input, ctx) => {
      if (isDelegated(ctx) || ctx.principal.type !== "user") throw new NotFound("kernel.inbox");
      const store = storeOf(unitOf(ctx, INBOX_NAMES.list_capability));
      const { items, total } = await listInbox(store, ctx.acting_for.sub, input);
      return { items: items.map(itemView), page: input.page, page_size: input.page_size, total_items: total };
    },
  });
}
