/**
 * The effective principal is part of the idempotency intent (`API-13`). The
 * claim is keyed on the acting principal, so without this a service acting
 * for two users would replay one user's output to the other.
 */
import { describe, expect, it } from "vitest";
import { Registry, createInvoker } from "../src/index.js";
import { descriptor, meta, testContext, testPorts } from "./helpers.js";

const define = (o: Parameters<typeof descriptor>[0] = {}) =>
  new Registry().define(descriptor(o));

const keyed = { ...meta, idempotency_key: "idem_shared" };

/** Exactly the same wire body and key, under two effective principals. */
const serviceFor = (effectiveSub: string) =>
  testContext({
    principal: { sub: "svc_agent", type: "service" },
    acting_for: { sub: effectiveSub, type: "user" },
  });

function counting(o: Parameters<typeof descriptor>[0] = {}) {
  const state = { runs: 0 };
  const cap = define({
    handler: async (input: unknown) => {
      state.runs += 1;
      return { firm: { id: `frm_${String(state.runs)}`, name: (input as { name: string }).name } };
    },
    ...o,
  });
  return { cap, state };
}

describe("API-13, the intent fingerprint binds the effective principal", () => {
  it("STILL replays for the same effective principal", async () => {
    const { ports, rec } = testPorts();
    const { cap, state } = counting();
    const invoke = createInvoker(ports);

    const first = await invoke(cap, { name: "N" }, serviceFor("usr_alice"), keyed);
    const second = await invoke(cap, { name: "N" }, serviceFor("usr_alice"), keyed);

    // An honest retry by the same user replays.
    expect(state.runs).toBe(1);
    expect(second).toEqual(first);
    expect(rec.logs.map((l) => l.event)).toContain("idempotent_replay");
  });

  it("CONFLICTS when the same service reuses a key for a different effective user", async () => {
    const { ports, rec } = testPorts();
    const { cap, state } = counting();
    const invoke = createInvoker(ports);

    await invoke(cap, { name: "N" }, serviceFor("usr_alice"), keyed);
    await expect(
      invoke(cap, { name: "N" }, serviceFor("usr_bob"), keyed),
    ).rejects.toMatchObject({ code: "conflict", status: 409 });

    // Never a replay across people, and the handler ran once.
    expect(state.runs).toBe(1);
    expect(rec.rows.at(-1)).toMatchObject({ result: "error", error_code: "conflict" });
  });

  it("does not mistake a different effective TYPE for the same intent", async () => {
    const { ports } = testPorts();
    const { cap, state } = counting();
    const invoke = createInvoker(ports);

    await invoke(cap, { name: "N" }, serviceFor("usr_alice"), keyed);
    await expect(
      invoke(
        cap,
        { name: "N" },
        testContext({
          principal: { sub: "svc_agent", type: "service" },
          acting_for: { sub: "usr_alice", type: "service" },
        }),
        keyed,
      ),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(state.runs).toBe(1);
  });
});
