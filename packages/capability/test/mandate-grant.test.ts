/**
 * A mandate's grant (`IDN-15`): the `MandateGrant` schema the kernel and apps
 * share validates a draft naming the covered agents (one or a fleet) with
 * their definition hash, capability entries pinned to a bounds-schema hash
 * with bounds valid against it, targets with SHA-256-over-JCS snapshot
 * hashes, caps per window, count and frequency, releasable data slots, the
 * assurance profile, task limits, `not_before` and `not_after`, the
 * notification policy, mitigation authority and the read set, and refuses
 * each malformed field. The hashes are SHA-256 over RFC 8785 bytes.
 */
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  MandateCap,
  MandateEntry,
  MandateGrant,
  MandateTarget,
  boundsSchemaSha256,
  canonicalize,
  boundsSchemaReadable,
  mandateBoundsIssues,
  mandateGrantJcs,
  mandateGrantSha256,
  targetSnapshotSha256,
} from "../src/index.js";

const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
const agent = (tag: string): string => `agt_${`${tag}${"0".repeat(26)}`.slice(0, 26)}`;
const HASH = "c".repeat(64);
const BOUNDS_SCHEMA = {
  type: "object",
  properties: { max_hours: { type: "integer", minimum: 1, maximum: 24 } },
  required: ["max_hours"],
  additionalProperties: false,
};

function grant(): MandateGrant {
  return {
    version: 1,
    grantor_sub: "usr_grantor",
    agents: { definition_name: "lab_reproducer", definition_hash: HASH, fleet_name: "reproducers", agent_ids: [agent("01KA"), agent("01KB")] },
    entries: [
      {
        capability: "lab.reserve_gpu_allocation",
        bounds_schema_sha256: "d".repeat(64),
        bounds: { max_hours: 4 },
        targets: [{ resource_type: "lab.run", id: "run_12", snapshot_sha256: "e".repeat(64) }],
        per_act: { currency: "USD", amount_micro: 20_000_000 },
        frequency: { count: 10, window: "day" },
        caps: [{ window: "day", currency: "USD", amount_micro: 200_000_000 }],
        mitigation: ["lab.release_gpu_allocation"],
      },
    ],
    caps: [
      { window: "mandate_life", currency: "USD", amount_micro: 1_000_000_000, exposure_micro: 2_000_000_000 },
      { window: "iso_week", count: 50 },
    ],
    releasable_slots: [{ resource_type: "lab.run", field: "summary" }],
    assurance: "strict",
    task_limits: { max_concurrent_tasks: 4, max_tasks_per_day: 40, max_rounds_per_task: 20, wall_clock_seconds: 3600 },
    not_before: "2026-11-03T00:00:00Z",
    not_after: "2026-11-17T00:00:00Z",
    notification: "daily_digest",
    read_set: { resource_types: ["lab.run"], data_classes: ["internal"] },
  };
}

/** The grant with one field replaced through `edit`; the original is untouched. */
function changed(edit: (draft: Record<string, unknown>) => void): unknown {
  const draft = structuredClone(grant()) as unknown as Record<string, unknown>;
  edit(draft);
  return draft;
}

const entryOf = (draft: Record<string, unknown>) => (draft["entries"] as Record<string, unknown>[])[0]!;

describe("MandateGrant", () => {
  it("validates a fleet draft with every field, and a single agent without a fleet name", () => {
    expect(MandateGrant.parse(grant())).toEqual(grant());
    const single = changed((draft) => {
      draft["agents"] = { definition_name: "lab_reproducer", definition_hash: HASH, agent_ids: [agent("01KA")] };
    });
    expect(MandateGrant.safeParse(single).success).toBe(true);
  });

  it("defaults nothing, so the parsed grant is the drafted bytes", () => {
    expect(mandateGrantJcs(MandateGrant.parse(grant()))).toBe(canonicalize(grant(), { strict: true }));
  });

  const refusals: [string, (draft: Record<string, unknown>) => void][] = [
    ["an unknown version", (draft) => void (draft["version"] = 2)],
    ["an unknown field", (draft) => void (draft["extends_itself"] = true)],
    ["no grantor", (draft) => void delete draft["grantor_sub"]],
    ["a replaced id that is no mandate id", (draft) => void (draft["replaces"] = "env_01")],
    ["no agent", (draft) => void ((draft["agents"] as Record<string, unknown>)["agent_ids"] = [])],
    ["an agent id that is no cloud agent id", (draft) => void ((draft["agents"] as Record<string, unknown>)["agent_ids"] = ["usr_01"])],
    ["an agent named twice", (draft) => void ((draft["agents"] as Record<string, unknown>)["agent_ids"] = [agent("01KA"), agent("01KA")])],
    ["more than one hundred agents", (draft) => void ((draft["agents"] as Record<string, unknown>)["agent_ids"] = Array.from({ length: 101 }, (_, i) => agent(`01K${String(i).padStart(3, "0")}`)))],
    ["an unnamed fleet", (draft) => void delete (draft["agents"] as Record<string, unknown>)["fleet_name"]],
    ["a definition hash that is no SHA-256", (draft) => void ((draft["agents"] as Record<string, unknown>)["definition_hash"] = "C".repeat(64))],
    ["no entry", (draft) => void (draft["entries"] = [])],
    ["an entry naming no app", (draft) => void (entryOf(draft)["capability"] = "reserve_gpu_allocation")],
    ["an entry not pinned to a bounds schema", (draft) => void delete entryOf(draft)["bounds_schema_sha256"]],
    ["bounds that are not an object", (draft) => void (entryOf(draft)["bounds"] = [4])],
    ["a target with no snapshot hash", (draft) => void (entryOf(draft)["targets"] = [{ resource_type: "lab.run", id: "run_12" }])],
    ["a recurring bound with no per-act cap", (draft) => void delete entryOf(draft)["per_act"]],
    ["a recurring bound with no cumulative cap", (draft) => void (entryOf(draft)["caps"] = [])],
    ["a recurring bound whose only cumulative cap counts", (draft) => void (entryOf(draft)["caps"] = [{ window: "day", count: 3 }])],
    ["a negative per-act amount", (draft) => void (entryOf(draft)["per_act"] = { currency: "USD", amount_micro: -1 })],
    ["a fractional amount", (draft) => void (draft["caps"] = [{ window: "day", currency: "USD", amount_micro: 1.5 }])],
    ["a money cap with no currency", (draft) => void (draft["caps"] = [{ window: "day", amount_micro: 10 }])],
    ["a cap that bounds nothing", (draft) => void (draft["caps"] = [{ window: "day" }])],
    ["a rolling window", (draft) => void (draft["caps"] = [{ window: "rolling_24h", count: 3 }])],
    ["mitigation naming no capability", (draft) => void (entryOf(draft)["mitigation"] = ["undo everything"])],
    ["a releasable slot naming a record", (draft) => void (draft["releasable_slots"] = [{ resource_type: "lab.run:run_12", field: "summary" }])],
    ["an unknown assurance profile", (draft) => void (draft["assurance"] = "trusting")],
    ["task limits missing a bound", (draft) => void delete (draft["task_limits"] as Record<string, unknown>)["max_rounds_per_task"]],
    ["no not_before", (draft) => void delete draft["not_before"]],
    ["no not_after", (draft) => void delete draft["not_after"]],
    ["a not_after that is no instant", (draft) => void (draft["not_after"] = "next fortnight")],
    ["a not_after at or before not_before", (draft) => void (draft["not_after"] = "2026-11-03T00:00:00Z")],
    ["an unknown notification policy", (draft) => void (draft["notification"] = "never")],
    ["a read set listing records", (draft) => void (draft["read_set"] = { resource_types: ["lab.run"], data_classes: ["internal"], records: ["run_12"] })],
    ["a read set with an unknown data class", (draft) => void (draft["read_set"] = { resource_types: ["lab.run"], data_classes: ["secret"] })],
  ];
  for (const [name, edit] of refusals) {
    it(`refuses ${name}`, () => {
      expect(MandateGrant.safeParse(changed(edit)).success).toBe(false);
    });
  }

  it("refuses two entries for one capability, which admission and a replacement's compare would read apart", () => {
    const drafted = grant();
    const entry = drafted.entries[0]!;
    const twice = { ...drafted, entries: [entry, { ...entry, bounds: {} }] };
    const parsed = MandateGrant.safeParse(twice);
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues.map((one) => one.path.join("."))).toContain("entries.1.capability");
  });

  it("exports its parts: entry, target and cap", () => {
    expect(MandateEntry.safeParse(grant().entries[0]).success).toBe(true);
    expect(MandateTarget.safeParse({ resource_type: "lab.run", id: "run_12", snapshot_sha256: HASH }).success).toBe(true);
    expect(MandateCap.safeParse({ window: "utc_month", count: 3 }).success).toBe(true);
  });
});

describe("the grant's hashes are SHA-256 over RFC 8785 bytes", () => {
  it("binds the grant's JCS bytes, whatever order its fields were written in", async () => {
    const reordered = Object.fromEntries(Object.entries(grant()).reverse()) as MandateGrant;
    expect(await mandateGrantSha256(reordered)).toBe(await mandateGrantSha256(grant()));
    expect(await mandateGrantSha256(grant())).toBe(sha(canonicalize(grant(), { strict: true })));
    const wider = changed((draft) => void (entryOf(draft)["bounds"] = { max_hours: 5 })) as MandateGrant;
    expect(await mandateGrantSha256(wider)).not.toBe(await mandateGrantSha256(grant()));
  });

  it("hashes a target's snapshot and a bounds schema the same way", async () => {
    const record = { id: "run_12", status: "queued", hours: 4 };
    expect(await targetSnapshotSha256({ hours: 4, status: "queued", id: "run_12" })).toBe(sha(canonicalize(record, { strict: true })));
    expect(await boundsSchemaSha256(BOUNDS_SCHEMA)).toBe(sha(canonicalize(BOUNDS_SCHEMA, { strict: true })));
  });

  it("refuses a value JSON cannot carry rather than hash a stand-in for it", async () => {
    await expect(targetSnapshotSha256({ at: undefined })).rejects.toThrow();
  });
});

describe("mandateBoundsIssues", () => {
  it("passes bounds valid against the stored JSON Schema and names each that is not", () => {
    expect(mandateBoundsIssues(BOUNDS_SCHEMA, { max_hours: 4 })).toEqual([]);
    expect(mandateBoundsIssues(BOUNDS_SCHEMA, { max_hours: 48 })).toHaveLength(1);
    expect(mandateBoundsIssues(BOUNDS_SCHEMA, { max_hours: 4, gpus: 8 })).not.toEqual([]);
    expect(mandateBoundsIssues(BOUNDS_SCHEMA, {})).not.toEqual([]);
  });

  it("answers an unreadable schema as one issue, never a throw", () => {
    expect(mandateBoundsIssues({ type: "no-such-type" }, { max_hours: 4 })).toEqual(["the bounds schema is not a JSON Schema the kernel reads"]);
  });
});

describe("boundsSchemaReadable", () => {
  it("refuses a schema naming a regular expression at any depth, which would run on every draft", () => {
    expect(boundsSchemaReadable({ type: "object", properties: { max_hours: { type: "integer" } } })).toBe(true);
    expect(boundsSchemaReadable({ type: "object", properties: { site: { type: "string", pattern: "^(a+)+$" } } })).toBe(false);
    expect(boundsSchemaReadable({ type: "object", patternProperties: { "^x": { type: "integer" } } })).toBe(false);
    expect(boundsSchemaReadable({ type: "object", anyOf: [{ properties: { s: { type: "string", pattern: "a" } } }] })).toBe(false);
  });
});
