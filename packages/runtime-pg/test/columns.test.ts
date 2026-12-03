/**
 * The stores read a `timestamptz` the same way whichever shape the driver
 * returns: a `Date` passed through, anything else parsed from its string.
 */
import { describe, expect, it } from "vitest";
import {
  createPgContactMessageStore,
  createPgContacts,
  createPgHeldEffectStore,
  listQuarantinedNotifications,
} from "../src/index.js";
import type { Queryable } from "../src/index.js";

const ISO = "2026-03-04T05:06:07.000Z";
const AT = new Date("2026-01-02T03:04:05.000Z");

function returning(...rows: Record<string, unknown>[]): Queryable {
  return { query: async () => ({ rows }) };
}

describe("runtime-pg timestamp reads", () => {
  it("held effects: a Date kept, a string parsed", async () => {
    const db = returning({ turn: 1, held_id: "hld_01", held_at: AT, inbox_posted_at: ISO, reconcile_until: null });
    const [effect] = await createPgHeldEffectStore({ client: async () => db }).due({ now: AT, limit: 1 });
    expect(effect?.held_at).toBe(AT);
    expect(effect?.inbox_posted_at).toEqual(new Date(ISO));
    expect(effect).not.toHaveProperty("reconcile_until");
  });

  it("notification drain: a string parsed", async () => {
    const [row] = await listQuarantinedNotifications({ client: async () => returning({ id: "ntf_01", staged_at: ISO, refusal_status: null }) });
    expect(row?.staged_at).toBe(ISO);
  });

  it("contacts: a Date kept, a string parsed", async () => {
    const at = async (received_at: unknown) =>
      (
        await createPgContacts({ handleOf: () => returning(), client: async () => returning({ channel: "email", received_at }) }).inboundByRef(
          "ind_1",
        )
      )?.received_at;
    expect(await at(AT)).toBe(AT);
    expect(await at(ISO)).toEqual(new Date(ISO));
  });

  it("contact messages: a Date kept, a string parsed", async () => {
    const db = returning({ kind: "a", attempted_at: AT }, { kind: "b", attempted_at: ISO });
    const store = createPgContactMessageStore({ handleOf: () => db, client: async () => db });
    const attempts = await store.attemptsSince({ contact_id: "cnt_01", since: AT });
    expect(attempts[0]?.at).toBe(AT);
    expect(attempts[1]?.at).toEqual(new Date(ISO));
  });
});
