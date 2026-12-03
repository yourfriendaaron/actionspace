/**
 * The kernel's inbox store in memory, with the SQL store's keys: an item is
 * unique per (app, kind, ref_id), a challenge is spent once and only while
 * live, an item resolves once, and a notification is staged once per (kind,
 * idempotency key). Roles and people come from the journey's grants.
 */
import type { GrantStore } from "../../../kernel/src/db/identity/grants.js";
import type { ConfirmationChallengeRow, InboxItemRow, InboxStore, StagedKernelNotification } from "../../../kernel/src/db/inbox/inbox.js";

export interface MemoryInboxStore extends InboxStore {
  readonly items: Map<string, InboxItemRow>;
  readonly challenges: Map<string, ConfirmationChallengeRow>;
  readonly notifications: StagedKernelNotification[];
}

export function memoryInboxStore(input: {
  grants: Pick<GrantStore, "findUserBySubject" | "listRoleNamesForSubject">;
  bindings: Map<string, string>;
}): MemoryInboxStore {
  const items = new Map<string, InboxItemRow>();
  const challenges = new Map<string, ConfirmationChallengeRow>();
  const notifications: StagedKernelNotification[] = [];
  let seq = 0;
  const byRef = (app: string, kind: string, refId: string) =>
    [...items.values()].find((item) => item.app === app && item.kind === kind && item.refId === refId);
  return {
    items,
    challenges,
    notifications,
    find: async (id) => {
      const row = items.get(id);
      return row === undefined ? undefined : { ...row };
    },
    findByRef: async (app, kind, refId) => byRef(app, kind, refId),
    insert: async (item) => {
      const held = byRef(item.app, item.kind, item.refId);
      if (held !== undefined) return { row: { ...held }, inserted: false };
      seq += 1;
      const row: InboxItemRow = {
        ...item,
        id: `${item.id}${String(seq)}`,
        status: "open",
        resolvedAt: undefined,
        resolvedBy: undefined,
        outcomeDeliveredAt: undefined,
        deliveryAttempts: 0,
        nextDeliveryAt: undefined,
      };
      items.set(row.id, row);
      return { row: { ...row }, inserted: true };
    },
    replacePayload: async (id, change) => {
      const row = items.get(id);
      if (row === undefined || row.status !== "open") return false;
      items.set(id, Object.assign({}, row, change));
      return true;
    },
    listFor: async (recipient, page) => {
      const all = [...items.values()].filter((item) => item.recipientSub === recipient).reverse();
      return { items: all.slice(page.offset, page.offset + page.limit), total: all.length };
    },
    issueChallenge: async (challenge) => {
      seq += 1;
      const id = `${challenge.id}${String(seq)}`;
      challenges.set(id, { ...challenge, id, spentAt: undefined, spentBy: undefined, voidAt: undefined });
    },
    liveChallenge: async (itemId) =>
      [...challenges.values()].filter((one) => one.inboxItemId === itemId && one.voidAt === undefined && one.spentAt === undefined).at(-1),
    findChallenge: async (id) => {
      const row = challenges.get(id);
      return row === undefined ? undefined : { ...row };
    },
    voidChallenges: async (itemId, at) => {
      for (const one of challenges.values()) {
        if (one.inboxItemId === itemId && one.voidAt === undefined && one.spentAt === undefined) one.voidAt = at;
      }
    },
    spendChallenge: async (id, subject, at) => {
      const one = challenges.get(id);
      if (one === undefined || one.spentAt !== undefined || one.voidAt !== undefined || one.expiresAt <= at) return false;
      one.spentAt = at;
      one.spentBy = subject;
      return true;
    },
    resolve: async (id, status, by, at) => {
      const row = items.get(id);
      if (row === undefined || row.status !== "open") return false;
      Object.assign(row, { status, resolvedBy: by, resolvedAt: at, nextDeliveryAt: at });
      return true;
    },
    dueToLapse: async (now, limit) =>
      [...items.values()].filter((item) => item.kind === "staged_act" && item.status === "open" && item.lapsesAt! <= now).slice(0, limit),
    undelivered: async (now, limit) =>
      [...items.values()]
        .filter((item) => item.kind === "staged_act" && item.status !== "open" && item.outcomeDeliveredAt === undefined && item.nextDeliveryAt! <= now)
        .slice(0, limit),
    markDelivered: async (id, at) => {
      const row = items.get(id);
      if (row !== undefined) Object.assign(row, { outcomeDeliveredAt: at, nextDeliveryAt: undefined });
    },
    markDeliveryFailed: async (id, next) => {
      const row = items.get(id);
      if (row !== undefined) Object.assign(row, { deliveryAttempts: row.deliveryAttempts + 1, nextDeliveryAt: next });
    },
    rolesOf: (subject, app) => input.grants.listRoleNamesForSubject(subject, app),
    boundAppOf: async (serviceId) => input.bindings.get(serviceId),
    isKernelUser: async (subject) => (await input.grants.findUserBySubject(subject)) !== undefined,
    stageNotification: async (notification) => {
      if (!notifications.some((one) => one.kind === notification.kind && one.idempotencyKey === notification.idempotencyKey)) {
        notifications.push(notification);
      }
    },
  };
}
