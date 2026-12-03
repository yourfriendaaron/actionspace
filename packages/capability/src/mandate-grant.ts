/**
 * A mandate's grant (`IDN-15`): the signed, immutable bounds of standing
 * authority a grantor gives one cloud agent or a fleet. The kernel and every
 * app validate a draft with the one schema here, and the kernel binds the
 * signature to the SHA-256 of its RFC 8785 (JCS) bytes, which are
 * `canonicalize(grant, { strict: true })` (`canonical.ts`, proven against the
 * RFC's samples). A grant names:
 *
 * - the agents covered, one or a fleet, with their definition's name and hash;
 * - capability entries, each pinned to the bounds-schema hash the kernel
 *   stored when the definition registered, with bounds valid against it,
 *   targets as recorded ids with SHA-256-over-JCS snapshot hashes, a per-act
 *   cap, a frequency, cumulative caps and the mitigation acts it authorises;
 * - caps per window over the whole mandate (money, exposure and count);
 * - the data slots an act may release, the assurance profile, task limits,
 *   the window it stands in, the notification policy and its read set.
 *
 * Every field is required where the schema says so and nothing is defaulted,
 * so the bytes a person signs are the bytes a draft sent. A recurring entry
 * (one with a frequency) carries both a per-act and a cumulative money cap.
 */

import { z } from "zod";
import { canonicalize, sha256Hex } from "./canonical.js";
import { DATA_CLASS_ORDER } from "./data-class.js";

/** The fixed calendar windows a cap counts over, plus the mandate's own life. */
export const MANDATE_WINDOWS = ["day", "iso_week", "utc_month", "mandate_life"] as const;
export type MandateWindow = (typeof MANDATE_WINDOWS)[number];

/** The most agents one mandate covers: a fleet's batch bound (`CAP-25`). */
export const MANDATE_MAX_AGENTS = 100;

const sha256 = z.string().length(64).regex(/^[0-9a-f]{64}$/, "a lowercase hex SHA-256");
const qualifiedCapability = z.string().max(128).regex(/^[a-z][a-z0-9-]*\.[a-z][a-z0-9_]*$/, "an <app>.<capability> name");
const qualifiedResource = z.string().max(128).regex(/^[a-z][a-z0-9-]*\.[a-z][a-z0-9_]*$/, "an <app>.<resource> type");
const agentId = z.string().max(30).regex(/^agt_[0-9A-HJKMNP-TV-Z]{26}$/, "a cloud agent id");
const mandateId = z.string().max(30).regex(/^mdt_[0-9A-HJKMNP-TV-Z]{26}$/, "a mandate id");
const currency = z.string().length(3).regex(/^[A-Z]{3}$/, "an ISO 4217 code");
const micro = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const instant = z.iso.datetime({ offset: true }).max(64);
const window = z.enum(MANDATE_WINDOWS);

/** A JSON value with every string and array capped (`SEC-23`): bounds, and the JSON Schema they are read against. */
export type BoundedJson = string | number | boolean | null | BoundedJson[] | { [key: string]: BoundedJson };
export const BoundedJson: z.ZodType<BoundedJson> = z.lazy(() =>
  z.union([
    z.string().max(4096),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(BoundedJson).max(256),
    z.record(z.string().max(128), BoundedJson),
  ]),
);

/** A JSON object of bounded values: an entry's bounds, or a bounds JSON Schema. */
export const BoundedJsonObject = z.record(z.string().max(128), BoundedJson);

/** A recorded record an entry may act on, pinned to the snapshot the grantor saw. */
export const MandateTarget = z.strictObject({
  resource_type: qualifiedResource,
  id: z.string().min(1).max(256),
  /** `targetSnapshotSha256` of the record as drafted. */
  snapshot_sha256: sha256,
});
export type MandateTarget = z.infer<typeof MandateTarget>;

/** One cap over one window: money in micro-units of a currency (`DATA-12`), exposure, or a count of acts. */
export const MandateCap = z
  .strictObject({
    window,
    currency: currency.optional(),
    amount_micro: micro.optional(),
    exposure_micro: micro.optional(),
    count: z.number().int().positive().max(1_000_000).optional(),
  })
  .superRefine((cap, issue) => {
    const money = cap.amount_micro !== undefined || cap.exposure_micro !== undefined;
    if (!money && cap.count === undefined) {
      issue.addIssue({ code: "custom", message: "A cap bounds an amount, an exposure or a count." });
    }
    if (money && cap.currency === undefined) {
      issue.addIssue({ code: "custom", path: ["currency"], message: "A money or exposure cap names its currency." });
    }
    if (!money && cap.currency !== undefined) {
      issue.addIssue({ code: "custom", path: ["currency"], message: "A currency belongs to a money or exposure cap." });
    }
  });
export type MandateCap = z.infer<typeof MandateCap>;

const perAct = z.strictObject({ currency, amount_micro: micro });

/** One capability the mandate covers, inside its bounds. */
export const MandateEntry = z
  .strictObject({
    capability: qualifiedCapability,
    /** The hash the kernel stored for this capability's bounds schema at registration. */
    bounds_schema_sha256: sha256,
    /** Valid against that schema (`mandateBoundsIssues`). */
    bounds: BoundedJsonObject,
    targets: z.array(MandateTarget).max(256),
    /** The most one act may move. */
    per_act: perAct.optional(),
    /** How often it may recur; a recurring entry carries a per-act and a cumulative money cap. */
    frequency: z.strictObject({ count: z.number().int().positive().max(1_000_000), window }).optional(),
    /** Cumulative caps on this entry alone. */
    caps: z.array(MandateCap).max(16),
    /** Mitigation authority: the cleanup acts run on this entry's target, under a version check, after pause or expiry. */
    mitigation: z.array(qualifiedCapability).max(16),
  })
  .superRefine((entry, issue) => {
    if (entry.frequency === undefined) return;
    if (entry.per_act === undefined) {
      issue.addIssue({ code: "custom", path: ["per_act"], message: "A recurring bound carries a per-act cap." });
    }
    if (!entry.caps.some((cap) => cap.amount_micro !== undefined)) {
      issue.addIssue({ code: "custom", path: ["caps"], message: "A recurring bound carries a cumulative money cap." });
    }
  });
export type MandateEntry = z.infer<typeof MandateEntry>;

/** The agents a mandate covers: one, or a fleet named at drafting and fixed at signing. */
const coveredAgents = z
  .strictObject({
    definition_name: z.string().max(64).regex(/^[a-z][a-z0-9_]*$/),
    definition_hash: sha256,
    /** A fleet's name; required for more than one agent. */
    fleet_name: z.string().min(1).max(64).optional(),
    agent_ids: z.array(agentId).min(1).max(MANDATE_MAX_AGENTS),
  })
  .superRefine((agents, issue) => {
    if (new Set(agents.agent_ids).size !== agents.agent_ids.length) {
      issue.addIssue({ code: "custom", path: ["agent_ids"], message: "Each agent is named once." });
    }
    if (agents.agent_ids.length > 1 && agents.fleet_name === undefined) {
      issue.addIssue({ code: "custom", path: ["fleet_name"], message: "A fleet is named." });
    }
  });

export const MandateGrant = z
  .strictObject({
    version: z.literal(1),
    /** The person granting; the kernel holds them and checks their own grant covers every entry. */
    grantor_sub: z.string().min(1).max(256),
    /** The mandate this one replaces, signed into its bytes. */
    replaces: mandateId.optional(),
    agents: coveredAgents,
    entries: z.array(MandateEntry).min(1).max(64),
    caps: z.array(MandateCap).max(16),
    /** The data slots an act may release outward. */
    releasable_slots: z
      .array(z.strictObject({ resource_type: qualifiedResource, field: z.string().max(64).regex(/^[a-z][a-z0-9_]*$/) }))
      .max(64),
    assurance: z.enum(["strict", "policy"]),
    task_limits: z.strictObject({
      max_concurrent_tasks: z.number().int().positive().max(MANDATE_MAX_AGENTS * 10),
      max_tasks_per_day: z.number().int().positive().max(100_000),
      max_rounds_per_task: z.number().int().positive().max(10_000),
      wall_clock_seconds: z.number().int().positive().max(30 * 24 * 3600),
    }),
    not_before: instant,
    not_after: instant,
    notification: z.enum(["each_act", "daily_digest"]),
    /** The mandate's own read set, intersected with the grantor's visibility. */
    read_set: z.strictObject({
      resource_types: z.array(qualifiedResource).max(64),
      data_classes: z.array(z.enum(DATA_CLASS_ORDER)).max(4),
    }),
  })
  .superRefine((grant, issue) => {
    // One entry per capability: admission and a replacement's compare read the same one.
    const capabilities = grant.entries.map((entry) => entry.capability);
    capabilities.forEach((capability, at) => {
      if (capabilities.indexOf(capability) !== at) {
        issue.addIssue({ code: "custom", path: ["entries", at, "capability"], message: "Each capability has one entry." });
      }
    });
    if (Date.parse(grant.not_after) <= Date.parse(grant.not_before)) {
      issue.addIssue({ code: "custom", path: ["not_after"], message: "A mandate ends after it starts." });
    }
  });
export type MandateGrant = z.infer<typeof MandateGrant>;

/** The grant's RFC 8785 bytes, as text: what the signing page shows and the hash covers. */
export function mandateGrantJcs(grant: MandateGrant): string {
  return canonicalize(grant, { strict: true });
}

/** Hex SHA-256 over the grant's RFC 8785 bytes: the value a signing challenge is bound to. */
export async function mandateGrantSha256(grant: MandateGrant): Promise<string> {
  return sha256Hex(mandateGrantJcs(grant));
}

/** Hex SHA-256 over a target record's RFC 8785 bytes, as an entry's `snapshot_sha256` pins it. */
export async function targetSnapshotSha256(record: unknown): Promise<string> {
  return sha256Hex(canonicalize(record, { strict: true }));
}

/** Hex SHA-256 over a bounds JSON Schema's RFC 8785 bytes, as the kernel stores it at registration. */
export async function boundsSchemaSha256(schema: unknown): Promise<string> {
  return sha256Hex(canonicalize(schema, { strict: true }));
}

/** Why `bounds` does not satisfy the JSON Schema `schema`; empty when it does, and one issue when the schema itself cannot be read. */
export function mandateBoundsIssues(schema: unknown, bounds: unknown): string[] {
  let validator: z.ZodType;
  try {
    validator = z.fromJSONSchema(schema as Parameters<typeof z.fromJSONSchema>[0]);
  } catch {
    return ["the bounds schema is not a JSON Schema the kernel reads"];
  }
  const parsed = validator.safeParse(bounds);
  return parsed.success ? [] : parsed.error.issues.map((issue) => `${issue.path.join(".") || "bounds"}: ${issue.message}`);
}

/** Whether the kernel can read `schema` as a bounds JSON Schema: a JSON object `mandateBoundsIssues` can validate against. */
export function boundsSchemaReadable(schema: unknown): boolean {
  if (typeof schema !== "object" || schema === null || Array.isArray(schema)) return false;
  // A registering app's regular expression would run on every draft and worker ask: no `pattern` at any depth.
  if (namesPattern(schema)) return false;
  try {
    z.fromJSONSchema(schema as Parameters<typeof z.fromJSONSchema>[0]);
    return true;
  } catch {
    return false;
  }
}

/** Whether a JSON Schema names `pattern` or `patternProperties` anywhere in it. */
function namesPattern(node: unknown): boolean {
  if (Array.isArray(node)) return node.some(namesPattern);
  if (typeof node !== "object" || node === null) return false;
  return Object.entries(node).some(([key, value]) => key === "pattern" || key === "patternProperties" || namesPattern(value));
}
