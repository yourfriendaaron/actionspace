/**
 * The one mandate-standing reader (`IDN-15`, `CAP-31b`): a mandate stands
 * only while active (or replaced by an active, no-wider replacement) and
 * `not_before <= at < not_after`. One past `not_after` stands nowhere, even
 * while its state still reads `active` because the tick has not run.
 * `packages/kernel/test/live/mandates.test.ts` pins `kernel.mandate_stands`
 * to these answers over the same state and window rows.
 */
import { describe, expect, it } from "vitest";
import { liveAuthorityVerdict, mandateEnded, mandateStanding, mandateStands } from "../src/live-authority.js";
import type { MandatePolicies } from "../src/live-authority.js";
import type { CoveredEntry, EnvelopeIntrospection, EnvelopeMandate, MandatePolicy, MandateState } from "../src/agent-ports.js";

const AT = new Date("2026-11-03T12:00:00.000Z");
const S = Math.floor(AT.getTime() / 1000);
const HOUR = 3600;

const entry = (max: number): CoveredEntry => ({ capability: "crm.create_firm", bounds: { max }, targets: [], slots: [], mitigation: [] });
const POLICY = {
  compare: (old: Record<string, unknown>, next: Record<string, unknown>) =>
    (next["max"] as number) < (old["max"] as number) ? "narrower" : next["max"] === old["max"] ? "equal" : "wider",
} as unknown as MandatePolicy;
const policies: MandatePolicies = (name) => (name === "create_firm" ? POLICY : undefined);

const mandate = (state: MandateState, not_before: number, not_after: number, replacement?: EnvelopeMandate["replacement"]): EnvelopeMandate => ({
  id: "mdt_01",
  state,
  not_before,
  not_after,
  ...(replacement === undefined ? {} : { replacement }),
});

const standing = (m: EnvelopeMandate) => mandateStanding({ mandate: m, entries: [entry(5)] }, AT, "crm", policies);

describe("mandateStanding, the standing table", () => {
  it.each([
    ["active inside its window", mandate("active", S - HOUR, S + HOUR), { kind: "standing", mandate_id: "mdt_01" }],
    ["active at its not_before exactly", mandate("active", S, S + HOUR), { kind: "standing", mandate_id: "mdt_01" }],
    ["active before its not_before", mandate("active", S + 1, S + HOUR), { kind: "refused", reason: "mandate_not_started" }],
    ["active at its not_after exactly", mandate("active", S - HOUR, S), { kind: "refused", reason: "mandate_inactive" }],
    ["active one second past its not_after, the tick not yet run", mandate("active", S - HOUR, S - 1), { kind: "refused", reason: "mandate_inactive" }],
    ["revoked", mandate("revoked", S - HOUR, S + HOUR), { kind: "refused", reason: "mandate_inactive" }],
    ["expired", mandate("expired", S - HOUR, S + HOUR), { kind: "refused", reason: "mandate_inactive" }],
    ["draft", mandate("draft", S - HOUR, S + HOUR), { kind: "refused", reason: "mandate_inactive" }],
    [
      "replaced by an active no-wider replacement",
      mandate("replaced", S - HOUR, S + HOUR, { id: "mdt_02", state: "active", entries: [entry(5)] }),
      { kind: "standing", mandate_id: "mdt_02" },
    ],
    [
      "replaced by an active narrower replacement",
      mandate("replaced", S - HOUR, S + HOUR, { id: "mdt_02", state: "active", entries: [entry(3)] }),
      { kind: "standing", mandate_id: "mdt_02" },
    ],
    [
      "replaced by a wider replacement",
      mandate("replaced", S - HOUR, S + HOUR, { id: "mdt_02", state: "active", entries: [entry(9)] }),
      { kind: "refused", reason: "replaced_wider" },
    ],
    [
      "replaced by a replacement that ended",
      mandate("replaced", S - HOUR, S + HOUR, { id: "mdt_02", state: "expired", entries: [entry(5)] }),
      { kind: "refused", reason: "mandate_inactive" },
    ],
    [
      "replaced by a no-wider replacement, one second past the envelope's mandate's not_after",
      mandate("replaced", S - HOUR, S - 1, { id: "mdt_02", state: "active", entries: [entry(5)] }),
      { kind: "refused", reason: "mandate_inactive" },
    ],
  ])("%s", (_label, row, expected) => {
    expect(standing(row)).toMatchObject(expected);
  });

  it("stands for nothing without a mandate, or on a window it cannot read", () => {
    expect(mandateStanding({}, AT, "crm", policies)).toEqual({ kind: "refused", reason: "mandate_inactive" });
    const unread = { id: "mdt_01", state: "active", not_before: S - HOUR } as unknown as EnvelopeMandate;
    expect(standing(unread)).toEqual({ kind: "refused", reason: "mandate_inactive" });
  });
});

describe("mandateStands and mandateEnded, over a row", () => {
  const row = (state: MandateState, notBefore: number, notAfter: number) => ({
    state,
    not_before: new Date(notBefore * 1000),
    not_after: new Date(notAfter * 1000),
  });

  it.each([
    ["active inside its window", row("active", S - HOUR, S + HOUR), true, false],
    ["active before its not_before", row("active", S + 1, S + HOUR), false, false],
    ["active one second past its not_after, the tick not yet run", row("active", S - HOUR, S - 1), false, true],
    ["active at its not_after exactly", row("active", S - HOUR, S), false, true],
    ["revoked", row("revoked", S - HOUR, S + HOUR), false, true],
    ["expired", row("expired", S - HOUR, S + HOUR), false, true],
    ["replaced", row("replaced", S - HOUR, S + HOUR), false, true],
  ])("%s", (_label, r, stands, ended) => {
    expect(mandateStands(r, AT)).toBe(stands);
    // A mitigation is due on an ended mandate: one past `not_after` is due though its state still reads active (`CAP-31c`).
    expect(mandateEnded(r, AT)).toBe(ended);
  });
});

describe("liveAuthorityVerdict, the point table", () => {
  const ENVELOPE = "env_01";
  const AGENT = "agt_01";
  const base: EnvelopeIntrospection = {
    active: true,
    envelope_id: ENVELOPE,
    agent_sub: AGENT,
    mode: "on_request",
    request_id: "req_01",
    requester_sub: "usr_01",
    tenant: "acme",
    capabilities: ["crm.create_firm"],
    read_set: { resource_types: ["firm"], data_classes: ["internal"] },
    exp: S + HOUR,
    paused: false,
    requester_roles: ["sales"],
    required_roles: ["sales"],
  };
  const mandated = (overrides: Partial<EnvelopeIntrospection> = {}): EnvelopeIntrospection => ({
    ...base,
    mode: "mandated",
    entries: [entry(5)],
    mandate: mandate("active", S - HOUR, S + HOUR),
    ...overrides,
  });
  const mitigation = { reservation_id: "rsv_01", capabilities: ["crm.reverse_firm"] };
  const ended = mandate("expired", S - HOUR, S + HOUR);

  // Each envelope's verdict at admit, dispatch and round; `pass` alone, or the refusal's reason.
  const table: [string, EnvelopeIntrospection, string, string, string][] = [
    ["a live envelope", base, "pass", "pass", "pass"],
    ["an inactive envelope", { ...base, active: false }, "envelope_inactive", "envelope_inactive", "envelope_inactive"],
    ["another envelope's answer", { ...base, envelope_id: "env_02" }, "envelope_inactive", "envelope_inactive", "envelope_inactive"],
    ["another agent's envelope", { ...base, agent_sub: "agt_02" }, "envelope_inactive", "envelope_inactive", "envelope_inactive"],
    ["an envelope at its exp", { ...base, exp: S }, "envelope_inactive", "envelope_inactive", "envelope_inactive"],
    ["an own-account envelope", { ...base, mode: "own_account" }, "pass", "envelope_inactive", "pass"],
    ["a mandate past its not_after, the tick not yet run", mandated({ mandate: mandate("active", S - HOUR, S - 1) }), "mandate_inactive", "mandate_inactive", "mandate_inactive"],
    ["a mandate not yet begun", mandated({ mandate: mandate("active", S + 1, S + HOUR) }), "mandate_not_started", "mandate_not_started", "mandate_not_started"],
    [
      "a mandate replaced wider",
      mandated({ mandate: mandate("replaced", S - HOUR, S + HOUR, { id: "mdt_02", state: "active", entries: [entry(9)] }) }),
      "replaced_wider",
      "replaced_wider",
      "replaced_wider",
    ],
    ["a paused agent", { ...base, paused: true }, "agent_paused", "agent_paused", "agent_paused"],
    ["a demoted requester", { ...base, requester_roles: [] }, "requester_demoted", "requester_demoted", "pass"],
    ["a mandated envelope on a standing mandate", mandated(), "pass", "pass", "pass"],
    [
      "a mitigation envelope, paused, its mandate ended and its grantor demoted",
      mandated({ mitigation, mandate: ended, paused: true, requester_roles: [] }),
      "pass",
      "pass",
      "mandate_inactive",
    ],
    ["a mitigation envelope at its exp", mandated({ mitigation, exp: S }), "envelope_inactive", "envelope_inactive", "envelope_inactive"],
  ];

  const verdict = (introspection: EnvelopeIntrospection, point: "admit" | "dispatch" | "round") => {
    const live = liveAuthorityVerdict(introspection, { at: AT, agent_sub: AGENT, envelope_id: ENVELOPE, point, app: "crm", policies });
    return live.kind === "pass" ? "pass" : live.reason;
  };

  it.each(table)("%s: admit %s, dispatch %s, round %s", (_label, introspection, admit, dispatch, round) => {
    expect(verdict(introspection, "admit")).toBe(admit);
    expect(verdict(introspection, "dispatch")).toBe(dispatch);
    expect(verdict(introspection, "round")).toBe(round);
  });

  it("passes a standing mandate's entries, and a mitigation envelope's mitigation, to the caller", () => {
    const at = { at: AT, agent_sub: AGENT, envelope_id: ENVELOPE, point: "admit", app: "crm", policies } as const;
    expect(liveAuthorityVerdict(mandated(), at)).toEqual({ kind: "pass", standing: { kind: "standing", mandate_id: "mdt_01", entries: [entry(5)] } });
    expect(liveAuthorityVerdict(mandated({ mitigation, mandate: ended }), at)).toEqual({ kind: "pass", mitigation });
  });

  it("matches any agent when the token names none, and stands no replacement without the app's policies", () => {
    expect(liveAuthorityVerdict({ ...base, agent_sub: "agt_02" }, { at: AT, agent_sub: undefined, envelope_id: ENVELOPE, point: "admit" })).toEqual({ kind: "pass" });
    const replaced = mandated({ mandate: mandate("replaced", S - HOUR, S + HOUR, { id: "mdt_02", state: "active", entries: [entry(5)] }) });
    expect(liveAuthorityVerdict(replaced, { at: AT, agent_sub: AGENT, envelope_id: ENVELOPE, point: "dispatch" })).toEqual({ kind: "refused", reason: "mandate_inactive" });
  });

  // A reserve reads the ledger's mandate row: its standing and the agent's membership, nothing of the envelope.
  const row = (state: MandateState, notBefore: number, notAfter: number, agent_ids: string[] = [AGENT]) => ({
    mandate: { state, not_before: new Date(notBefore * 1000), not_after: new Date(notAfter * 1000), agent_ids },
  });
  it.each([
    ["a standing mandate naming the agent", row("active", S - HOUR, S + HOUR), "pass"],
    ["no mandate row", { mandate: undefined }, "mandate_inactive"],
    ["a mandate past its not_after, the tick not yet run", row("active", S - HOUR, S - 1), "mandate_inactive"],
    ["a mandate not yet begun", row("active", S + 1, S + HOUR), "mandate_inactive"],
    ["a revoked mandate", row("revoked", S - HOUR, S + HOUR), "mandate_inactive"],
    ["a mandate naming another agent", row("active", S - HOUR, S + HOUR, ["agt_02"]), "mandate_inactive"],
  ])("reserve on %s: %s", (_label, subject, expected) => {
    const live = liveAuthorityVerdict(subject, { at: AT, agent_sub: AGENT, point: "reserve" });
    expect(live.kind === "pass" ? "pass" : live.reason).toBe(expected);
  });
});
