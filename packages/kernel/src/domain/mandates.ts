// SECURITY: drafts, signs, revokes, replaces and reviews a cloud agent's standing authority, `contracts/security.md` "Security-sensitive paths".
/**
 * Mandates (as-8wp.3, `IDN-15`): a grantor's signed, immutable, expiring
 * grant of standing authority to one cloud agent or a fleet.
 *
 * - **Drafting** (`IDN-15a`). The grantor, or an app acting for them, posts a
 *   grant that validates against `MandateGrant`. The kernel checks it covers
 *   only what it may: active agents of the named definition, entries the
 *   definition offers with bounds valid against the schema it stored, a read
 *   set inside the definition's, a window ending after now, and a grantor
 *   whose own grant reaches every entry and mitigation act (`forbidden`
 *   otherwise). The draft carries one signing challenge, single use and
 *   living 24 hours; an unsigned draft lapses with it.
 * - **Signing** happens only on the kernel's page (`surfaces/mandate-sign.ts`)
 *   behind sign-in and a step-up (`IDN-13a`): `signMandate` checks the
 *   challenge, recomputes the SHA-256 over the stored grant's RFC 8785 bytes
 *   and compares it with the draft's and the page's, checks the coverage and
 *   the grantor's authority again, snapshots the roles the grant relies on as
 *   `required_roles`, and activates the draft, moving its predecessor to
 *   `replaced` in the same transaction. No capability, token or MCP client signs.
 * - **Revoked or replaced, never edited** (`IDN-15b`). The grantor, a covered
 *   agent's sponsor or a kernel admin revokes, with no step-up. A replacement
 *   is a new draft naming its predecessor and sharing its `chain_id`.
 * - **Reviewed** (`IDN-15c`). The kernel tick (`ARCH-22`) expires what has
 *   ended, posts a `mandate_review` item to the grantor at each
 *   `mandate_review_days` cadence, posts to the grantor and each covered
 *   agent's sponsor and stages `kernel.mandate_review_overdue` for each once a
 *   review waits 14 days, and posts a daily-digest mandate's `mandate_digest`
 *   item with its staged notification. None of it changes authority.
 *
 * Other kernel modules read a mandate only through `loadMandate` and
 * `mandateChainId`, which read an active mandate past `not_after` as expired.
 */

import { z } from "zod";
import {
  Conflict,
  DomainError,
  Forbidden,
  MandateGrant,
  NotFound,
  defineNotificationKind,
  fitNotificationLabel,
  mandateBoundsIssues,
  mandateGrantJcs,
  mandateEnded,
  mandateGrantSha256,
  mandateStands,
} from "@yourfriendaaron/capability";
import type { AuditEnvelope, Logger } from "@yourfriendaaron/capability";
import { prefixedId } from "../id/ulid.js";
import { newCorrelationId, newRequestId } from "../ids.js";
import { kernelIdentity } from "../identity/policy.js";
import type { AgentStore } from "../db/agents/store.js";
import type { MandateRow, MandateState, MandateStore } from "../db/agents/mandates.js";
import type { GrantStore } from "../db/identity/grants.js";
import type { InboxStore, NewInboxItem } from "../db/inbox/inbox.js";
import { appOf, appsOf, rolesReliedOn } from "./agent-requests.js";

export type { MandateListScope, MandateRow, MandateState, MandateStore } from "../db/agents/mandates.js";
export { createMandateStore } from "../db/agents/mandates.js";

/** A mandate as other modules read it: its state as of the read, an active one past `not_after` reading expired. */
export type MandateRecord = MandateRow;

/** The kernel's mandate names: the approved ones and the placeholders it adds. */
export const MANDATE_NAMES = {
  /** The tokenless identity the tick audits an expiry under (`AUD-06` 6d). */
  operator: "operator:mandates",
  sign_action: "kernel.sign_mandate",
  expire_action: "kernel.expire_mandate",
  /** What stages the review and digest notifications: the tick's mandate step. */
  tick_action: "kernel.mandate_tick",
  review_overdue_notification: "kernel.mandate_review_overdue",
  /** A placeholder: the spec names the digest's inbox kind, not its notification kind. */
  digest_notification: "kernel.mandate_digest",
  /** The inbox items' app: the kernel's own. */
  app: "kernel",
} as const;

/** `ARCH-22d`: the mandate step's timing on the kernel tick. */
export const MANDATE_TIMING = Object.freeze({
  /** A draft's signing challenge lives this long; the draft lapses with it. */
  challenge_seconds: 24 * 3600,
  /** The review cadence when the kernel's config names none. */
  review_days_default: 90,
  /** A review unanswered this long posts to the grantor and the sponsors. */
  review_overdue_seconds: 14 * 24 * 3600,
  /** The most rows one tick moves in each step. */
  tick_batch: 50,
  /** The overdue and digest notifications' time to live (`NTF-02`). */
  notification_ttl_seconds: 7 * 24 * 3600,
});

/** The signing page's path for a mandate. */
export function signPathOf(mandateId: string): string {
  return `/mandates/${mandateId}/sign`;
}

/** The most a mandate notification's definition name holds; a longer name is cut to it at staging. */
export const MANDATE_DEFINITION_LABEL_MAX = 64;

/** A review left unanswered: a label and the link to the item, never the grant (`NTF-04`). */
export const MANDATE_REVIEW_OVERDUE = defineNotificationKind({
  name: MANDATE_NAMES.review_overdue_notification,
  channel: "email",
  data_class: "internal",
  required: { reason: "A mandate's standing authority went unreviewed by its grantor for 14 days; its grantor and its agents' sponsors must know." },
  ttl_seconds: MANDATE_TIMING.notification_ttl_seconds,
  parameters: z.strictObject({ definition_name: z.string().min(1).max(MANDATE_DEFINITION_LABEL_MAX) }),
  link_path: (recordId: string) => `/inbox/${recordId}`,
  render: ({ definition_name }) => ({
    subject: `A mandate for ${definition_name} is waiting for review`,
    text: `A mandate for ${definition_name} has waited 14 days for its grantor's review. It still stands until it ends; the review is in your inbox.`,
  }),
});

/** A daily-digest mandate's day: a label and the link to the item (`NTF-04`). */
export const MANDATE_DIGEST = defineNotificationKind({
  name: MANDATE_NAMES.digest_notification,
  channel: "email",
  data_class: "internal",
  required: false,
  ttl_seconds: MANDATE_TIMING.notification_ttl_seconds,
  parameters: z.strictObject({ definition_name: z.string().min(1).max(MANDATE_DEFINITION_LABEL_MAX) }),
  link_path: (recordId: string) => `/inbox/${recordId}`,
  render: ({ definition_name }) => ({
    subject: `Today's digest for your mandate for ${definition_name}`,
    text: `The digest of what your mandate for ${definition_name} covered today is in your inbox.`,
  }),
});

/** The stores a mandate operation reads and writes, on one unit of work. */
export interface MandateStores {
  mandates: MandateStore;
  agents: AgentStore;
  grants: GrantStore;
  /** Whether a subject is a cloud agent: an agent grants and signs nothing. */
  isCloudAgent(sub: string): Promise<boolean>;
}

/** The state of `row` at `now`: an active mandate past `not_after` is expired even before the tick writes it. */
export function effectiveState(row: Pick<MandateRow, "state" | "notAfter">, now: Date): MandateState {
  return row.state === "active" && row.notAfter.getTime() <= now.getTime() ? "expired" : row.state;
}

/** `IDN-15`: whether `row` stands at `at`, by the one reader (`mandateStands`); `kernel.mandate_stands` asks the same in SQL. */
export function mandateRowStands(row: Pick<MandateRow, "state" | "notBefore" | "notAfter">, at: Date): boolean {
  return mandateStands({ state: row.state, not_before: row.notBefore, not_after: row.notAfter }, at);
}

/** Whether `row` will never stand again (`mandateEnded`): a chain whose every mandate ended owes its mitigation (`CAP-31c`). */
export function mandateRowEnded(row: Pick<MandateRow, "state" | "notBefore" | "notAfter">, at: Date): boolean {
  return mandateEnded({ state: row.state, not_before: row.notBefore, not_after: row.notAfter }, at);
}

/** One mandate as other kernel modules read it; `undefined` when the kernel holds none. */
export async function loadMandate(store: Pick<MandateStore, "find">, id: string, now: Date): Promise<MandateRecord | undefined> {
  const row = await store.find(id);
  return row === undefined ? undefined : { ...row, state: effectiveState(row, now) };
}

/** The chain a mandate belongs to: its first mandate's id, which a replacement keeps. */
export async function mandateChainId(store: Pick<MandateStore, "find">, id: string): Promise<string | undefined> {
  return (await store.find(id))?.chainId;
}

function invalid(detail: string): DomainError {
  return new DomainError({ code: "invalid_input", status: 422, detail });
}

/** Why a grant does not fit the agents and definition it names; empty when it fits. */
export async function coverageProblems(stores: Pick<MandateStores, "agents">, grant: MandateGrant, now: Date): Promise<string[]> {
  const problems: string[] = [];
  const definition = await stores.agents.findDefinition(grant.agents.definition_hash);
  if (definition === undefined || definition.name !== grant.agents.definition_name) {
    return ["the definition hash names no registered version of the named definition"];
  }
  if (!definition.definition.authority_modes.includes("mandated")) problems.push("the definition does not run mandated");
  for (const id of grant.agents.agent_ids) {
    const agent = await stores.agents.findAgent(id);
    if (agent === undefined || agent.lifecycle !== "active" || agent.definitionHash !== definition.hash) {
      problems.push(`${id} is not an active cloud agent of the definition`);
    }
  }
  const offered = new Set(definition.definition.offered_capabilities);
  for (const entry of grant.entries) {
    const stored = definition.mandateBounds?.[entry.capability];
    if (!offered.has(entry.capability)) problems.push(`${entry.capability} is not offered by the definition`);
    else if (stored === undefined) problems.push(`${entry.capability} registered no bounds schema`);
    else if (stored.sha256 !== entry.bounds_schema_sha256) problems.push(`${entry.capability} pins another bounds schema`);
    else problems.push(...mandateBoundsIssues(stored.schema, entry.bounds).map((issue) => `${entry.capability} ${issue}`));
  }
  const declared = definition.definition.read_set;
  const types = grant.read_set.resource_types.filter((type) => !declared.resource_types.includes(type));
  const classes = grant.read_set.data_classes.filter((cls) => !declared.data_classes.includes(cls));
  if (types.length + classes.length > 0) problems.push(`the read set reaches past the definition's: ${[...types, ...classes].join(", ")}`);
  if (Date.parse(grant.not_after) <= now.getTime()) problems.push("the mandate ends at or before now");
  return problems;
}

/**
 * The grantor's authority over a grant: every entry and mitigation act is a
 * capability the kernel knows the required scope of, and the grantor's roles
 * on its app grant that scope. `missing` names each that is not; `roles` are
 * the roles relied on, snapshotted at signing.
 */
export async function grantorAuthority(
  grants: GrantStore,
  grantorSub: string,
  grant: MandateGrant,
): Promise<{ missing: string[]; roles: string[] }> {
  const capabilities = [...new Set(grant.entries.flatMap((entry) => [entry.capability, ...entry.mitigation]))].sort();
  const missing: string[] = [];
  const scopes: string[] = [];
  for (const qualified of capabilities) {
    const app = appOf(qualified);
    const required = kernelIdentity().capability(qualified)?.requiredScope;
    // Fails closed: a capability whose scope the kernel cannot read is one the grantor cannot be shown to hold.
    if (required === undefined || !(await grants.listScopesForSubject(grantorSub, app)).includes(required)) missing.push(qualified);
    else scopes.push(required);
  }
  const roles = missing.length > 0 ? [] : await rolesReliedOn(grants, grantorSub, appsOf(capabilities), scopes);
  return { missing, roles };
}

export interface DraftMandateInput {
  grant: MandateGrant;
  /** The person the draft is for: the caller, or the person an app acts for. */
  actorSub: string;
  /** For a replacement: the active mandate the grant's `replaces` names. */
  predecessorId?: string;
  now: Date;
}

/**
 * Draft a mandate, or a replacement for an active one. Throws `Forbidden`
 * for a grant naming another grantor, a grantor who is not a person the
 * kernel holds, or one whose grant misses an entry; `invalid_input` for a
 * grant that does not fit its agents and definition; `NotFound` for an
 * unknown or unseen predecessor and `Conflict` for one no longer active.
 */
export async function draftMandate(stores: MandateStores, input: DraftMandateInput): Promise<MandateRow> {
  const { grant, now } = input;
  if (grant.grantor_sub !== input.actorSub) throw new Forbidden("business_rule", "A mandate is drafted for its own grantor only.");
  if ((await stores.isCloudAgent(grant.grantor_sub)) || (await stores.grants.findUserBySubject(grant.grantor_sub)) === undefined) {
    throw new Forbidden("business_rule", "A grantor is a person the kernel holds, never a cloud agent.");
  }
  if (grant.replaces !== input.predecessorId) {
    throw invalid(input.predecessorId === undefined ? "A new mandate replaces nothing; replace_mandate names its predecessor." : "The grant names the mandate it replaces.");
  }
  let chainId: string | undefined;
  if (input.predecessorId !== undefined) {
    const predecessor = await stores.mandates.find(input.predecessorId);
    if (predecessor === undefined || predecessor.grantorSub !== input.actorSub) throw new NotFound("kernel.mandate", input.predecessorId);
    if (effectiveState(predecessor, now) !== "active") {
      throw new Conflict("mandate_not_active", "Only an active mandate is replaced; a revoked, replaced or expired one stays as it is.");
    }
    chainId = predecessor.chainId;
  }
  const problems = await coverageProblems(stores, grant, now);
  if (problems.length > 0) throw invalid(`The grant does not fit what it names: ${problems.join("; ")}`);
  const { missing } = await grantorAuthority(stores.grants, grant.grantor_sub, grant);
  if (missing.length > 0) {
    throw new Forbidden("business_rule", `The grantor's own grant does not reach every entry: ${missing.join(", ")}`);
  }
  const id = prefixedId("mdt", now.getTime());
  const row = {
    id,
    chainId: chainId ?? id,
    predecessorId: input.predecessorId,
    grantorSub: grant.grantor_sub,
    definitionName: grant.agents.definition_name,
    definitionHash: grant.agents.definition_hash,
    agentIds: [...grant.agents.agent_ids],
    grant,
    grantSha256: await mandateGrantSha256(grant),
    notBefore: new Date(grant.not_before),
    notAfter: new Date(grant.not_after),
    challengeId: prefixedId("mch", now.getTime()),
    challengeExpiresAt: new Date(now.getTime() + MANDATE_TIMING.challenge_seconds * 1000),
    createdBy: input.actorSub,
    createdAt: now,
  };
  await stores.mandates.insert(row);
  const held = await stores.mandates.find(id);
  if (held === undefined) throw new NotFound("kernel.mandate", id);
  return held;
}

/** Every fixed reason a signature is refused; never a subject or a grant value (`SEC-05`). */
export type MandateSigningRefusal =
  | "not_found"
  | "not_draft"
  | "challenge_replayed"
  | "challenge_expired"
  | "grant_changed"
  | "signer_is_agent"
  | "grantor_lacks_authority"
  | "grant_invalid"
  | "predecessor_not_active";

/** A refusal raised inside the signature's transaction, so nothing it wrote commits. */
export class MandateSigningRefused extends Error {
  constructor(readonly reason: MandateSigningRefusal) {
    super(`the mandate signature was refused: ${reason}`);
    this.name = "MandateSigningRefused";
  }
}

/** What the signing page shows: the grantor's own draft, its JCS bytes, and the live challenge. */
export interface MandateSigningView {
  mandate: MandateRow;
  /** The grant's RFC 8785 bytes, which the page renders and the hash binds. */
  jcs: string;
  /** Absent when the draft cannot be signed now. */
  challengeId: string | undefined;
}

/** The mandate as its grantor sees it; `undefined` for anyone else (`404`, never `403`). */
export async function mandateSigningView(
  store: Pick<MandateStore, "find">,
  subject: string,
  mandateId: string,
  now: Date,
): Promise<MandateSigningView | undefined> {
  const row = await store.find(mandateId);
  if (row === undefined || row.grantorSub !== subject) return undefined;
  const live = row.state === "draft" && row.challengeSpentAt === undefined && row.challengeExpiresAt.getTime() > now.getTime();
  return { mandate: { ...row, state: effectiveState(row, now) }, jcs: mandateGrantJcs(row.grant), challengeId: live ? row.challengeId : undefined };
}

/** One unit of mandate work: the stores and the audit door on one transaction (`AUD-10`). */
export interface MandateUnit extends MandateStores {
  inbox: InboxStore;
  audit(envelope: AuditEnvelope): Promise<void>;
}

/** Runs `work` in one transaction; a throw rolls back every write in it. */
export type MandateTransaction = <T>(work: (unit: MandateUnit) => Promise<T>) => Promise<T>;

export interface SignMandateInput {
  mandateId: string;
  challengeId: string;
  /** The hash the page showed, carried by its form. */
  displayedHash: string;
  /** The session's subject, which the step-up proved. */
  subject: string;
  now: Date;
  correlationId: string;
  /** The kernel's review cadence in days (`mandate_review_days`). */
  reviewDays: number;
}

/** The signature's audit row (`AUD-03`): the session is not a kernel token, so `jti` is null (`AUD-06` 6d). */
function signEnvelope(row: MandateRow, input: SignMandateInput, audit: { app: string; build_stamp: string }): AuditEnvelope {
  return {
    id: prefixedId("aud", input.now.getTime()),
    ts: input.now.toISOString(),
    app: audit.app,
    build_stamp: audit.build_stamp,
    action: MANDATE_NAMES.sign_action,
    result: "success",
    surface: "ui",
    principal: { sub: input.subject, type: "user", jti: null },
    acting_for: { sub: input.subject, type: "user" },
    resource: { type: "kernel.mandate", id: row.id },
    request: { id: newRequestId(), correlation_id: input.correlationId },
    extra: {
      "kernel.step_up": "verified",
      "kernel.mandate_chain": row.chainId,
      "kernel.grant_sha256": row.grantSha256,
    },
  };
}

/**
 * Sign a draft, in one transaction: the draft is the signer's and still a
 * draft; the challenge is its own, unspent and live; the grant's recomputed
 * hash is the draft's and the page's; the grant still fits its agents and
 * definition and the grantor's own grant still reaches every entry. The
 * challenge is spent once, the roles relied on are snapshotted, the first
 * review is scheduled and a predecessor moves to `replaced`. Throws
 * `MandateSigningRefused` otherwise.
 */
export async function signMandate(
  transaction: MandateTransaction,
  input: SignMandateInput,
  audit: { app: string; build_stamp: string },
): Promise<MandateRow> {
  return transaction(async (unit) => {
    const row = await unit.mandates.find(input.mandateId);
    if (row === undefined || row.grantorSub !== input.subject) throw new MandateSigningRefused("not_found");
    if (await unit.isCloudAgent(input.subject)) throw new MandateSigningRefused("signer_is_agent");
    if (row.challengeId !== input.challengeId) throw new MandateSigningRefused("not_found");
    if (row.challengeSpentAt !== undefined) throw new MandateSigningRefused("challenge_replayed");
    if (row.state !== "draft") throw new MandateSigningRefused("not_draft");
    if (row.challengeExpiresAt.getTime() <= input.now.getTime()) throw new MandateSigningRefused("challenge_expired");
    // The stored bytes, read again: a grant that no longer parses or hashes to what was shown signs nothing.
    const parsed = MandateGrant.safeParse(row.grant);
    if (!parsed.success) throw new MandateSigningRefused("grant_changed");
    const hash = await mandateGrantSha256(parsed.data);
    if (hash !== row.grantSha256 || hash !== input.displayedHash) throw new MandateSigningRefused("grant_changed");
    if ((await coverageProblems(unit, parsed.data, input.now)).length > 0) throw new MandateSigningRefused("grant_invalid");
    const authority = await grantorAuthority(unit.grants, row.grantorSub, parsed.data);
    if (authority.missing.length > 0) throw new MandateSigningRefused("grantor_lacks_authority");
    if (row.predecessorId !== undefined && (await unit.mandates.markReplaced(row.predecessorId)) === undefined) {
      throw new MandateSigningRefused("predecessor_not_active");
    }
    const signed = await unit.mandates.sign(row.id, {
      challengeId: input.challengeId,
      at: input.now,
      requiredRoles: authority.roles,
      reviewDueAt: new Date(input.now.getTime() + input.reviewDays * 24 * 3600 * 1000),
    });
    if (signed === undefined) throw new MandateSigningRefused("challenge_replayed");
    await unit.audit(signEnvelope(signed, input, audit));
    return signed;
  });
}

export interface RevokeMandateInput {
  id: string;
  actor: { sub: string; admin: boolean };
  now: Date;
}

/** Whether `sub` sponsors any agent the mandate covers. */
async function sponsorsAny(agents: AgentStore, row: MandateRow, sub: string): Promise<boolean> {
  for (const id of row.agentIds) {
    if ((await agents.findAgent(id))?.sponsorSub === sub) return true;
  }
  return false;
}

/**
 * Revoke a draft or an active mandate, with no step-up: by its grantor, a
 * covered agent's sponsor or a kernel admin (`IDN-15b`); anyone else is
 * `forbidden`. A second revoke changes nothing; a replaced or expired
 * mandate is `conflict`.
 */
export async function revokeMandate(
  stores: Pick<MandateStores, "mandates" | "agents">,
  input: RevokeMandateInput,
): Promise<{ mandate: MandateRow; outcome: "revoked" | "already_revoked" }> {
  const row = await stores.mandates.find(input.id);
  if (row === undefined) throw new NotFound("kernel.mandate", input.id);
  if (!input.actor.admin && row.grantorSub !== input.actor.sub && !(await sponsorsAny(stores.agents, row, input.actor.sub))) {
    throw new Forbidden("business_rule", "Only the grantor, a covered agent's sponsor or a kernel admin revokes a mandate.");
  }
  if (row.state === "revoked") return { mandate: row, outcome: "already_revoked" };
  const revoked = await stores.mandates.revoke(row.id, input.actor.sub, input.now);
  if (revoked === undefined) {
    throw new Conflict("mandate_ended", "The mandate was replaced or has expired; it grants nothing to revoke.");
  }
  return { mandate: revoked, outcome: "revoked" };
}

/** The review item's id in the inbox: the mandate and the due date it answers. */
export function reviewRefOf(row: Pick<MandateRow, "id" | "reviewDueAt">): string {
  return `${row.id}:${row.reviewDueAt?.toISOString() ?? "none"}`;
}

/**
 * The grantor confirms a mandate's review (`IDN-15c`): it records when, sets
 * the next due date one cadence on and closes every open review item for
 * that due date: the grantor's, and the overdue ones posted to the grantor
 * and each covered agent's sponsor. Only the grantor (`forbidden`
 * otherwise), and only an active mandate (`conflict`).
 */
export async function completeMandateReview(
  stores: Pick<MandateStores, "mandates" | "agents"> & { inbox: InboxStore },
  input: { id: string; actorSub: string; now: Date; reviewDays: number },
): Promise<MandateRow> {
  const row = await stores.mandates.find(input.id);
  if (row === undefined) throw new NotFound("kernel.mandate", input.id);
  if (row.grantorSub !== input.actorSub) throw new Forbidden("business_rule", "Only a mandate's grantor confirms its review.");
  if (effectiveState(row, input.now) !== "active") throw new Conflict("mandate_not_active", "Only an active mandate is reviewed.");
  const ref = reviewRefOf(row);
  const recipients = new Set([row.grantorSub]);
  for (const id of row.agentIds) {
    const sponsor = (await stores.agents.findAgent(id))?.sponsorSub;
    if (sponsor !== undefined) recipients.add(sponsor);
  }
  const refs = [ref, ...[...recipients].sort().map((recipient) => `${ref}:overdue:${recipient}`)];
  // One unit's client runs one query at a time: each ref in turn.
  const items = [];
  for (const refId of refs) items.push(await stores.inbox.findByRef(MANDATE_NAMES.app, "mandate_review", refId));
  const next = new Date(input.now.getTime() + input.reviewDays * 24 * 3600 * 1000);
  const reviewed = await stores.mandates.completeReview(row.id, input.now, next);
  if (reviewed === undefined) throw new Conflict("mandate_not_active", "Only an active mandate is reviewed.");
  for (const item of items) {
    if (item !== undefined && item.status === "open") await stores.inbox.resolve(item.id, "confirmed", input.actorSub, input.now);
  }
  return reviewed;
}

export interface MandateTickDeps {
  transaction: MandateTransaction;
  logger: Logger;
  /** The kernel's review cadence in days (`mandate_review_days`). */
  reviewDays: number;
  app: string;
  build_stamp: string;
}

export interface MandateTickReport {
  expired: number;
  reviews_posted: number;
  reviews_overdue: number;
  digests_posted: number;
}

/** An expiry's audit row: the tokenless mandate operator (`AUD-06` 6d), identifiers only. */
function expireEnvelope(row: MandateRow, at: Date, audit: { app: string; build_stamp: string }): AuditEnvelope {
  return {
    id: prefixedId("aud", at.getTime()),
    ts: at.toISOString(),
    app: audit.app,
    build_stamp: audit.build_stamp,
    action: MANDATE_NAMES.expire_action,
    result: "success",
    surface: "job",
    principal: { sub: MANDATE_NAMES.operator, type: "service", jti: null },
    acting_for: { sub: MANDATE_NAMES.operator, type: "service" },
    resource: { type: "kernel.mandate", id: row.id },
    request: { id: newRequestId(), correlation_id: newCorrelationId() },
    extra: { "kernel.mandate_chain": row.chainId, "kernel.lapsed_draft": row.signedAt === undefined },
  };
}

/** A kernel inbox item for a mandate: plain text, no handoff, no confirmation. */
function mandateItem(fields: { kind: "mandate_review" | "mandate_digest"; refId: string; recipientSub: string; rendered: string; deadline: Date; now: Date }): NewInboxItem {
  return {
    id: prefixedId("ibx", fields.now.getTime()),
    kind: fields.kind,
    app: MANDATE_NAMES.app,
    refId: fields.refId,
    payloadHash: undefined,
    rendered: fields.rendered,
    recipientSub: fields.recipientSub,
    deadline: fields.deadline,
    handoff: undefined,
    agentSub: undefined,
    requesterSub: undefined,
    capability: undefined,
    confirmerRole: undefined,
    fourEyes: undefined,
    onConfirm: undefined,
    postedAt: fields.now,
    lapsesAt: undefined,
    lapsedFrom: undefined,
    correlationId: newCorrelationId(),
  };
}

/** The UTC midnight starting `now`'s day. */
function dayStartOf(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

/**
 * The mandate step of the kernel tick (`ARCH-22`), one run: expire what has
 * ended, post each due review, post and notify each review left 14 days, and
 * post each daily digest. One transaction per mandate; one mandate's failure
 * leaves the rest to run and stays owed to the next run.
 */
export async function runMandateTick(deps: MandateTickDeps, now: Date): Promise<MandateTickReport> {
  const report: MandateTickReport = { expired: 0, reviews_posted: 0, reviews_overdue: 0, digests_posted: 0 };
  const audit = { app: deps.app, build_stamp: deps.build_stamp };
  report.expired = await deps.transaction(async (unit) => {
    const expired = await unit.mandates.expireDue(now, MANDATE_TIMING.tick_batch);
    for (const row of expired) await unit.audit(expireEnvelope(row, now, audit));
    return expired.length;
  });

  const each = async (rows: MandateRow[], step: string, work: (unit: MandateUnit, row: MandateRow) => Promise<boolean>): Promise<number> => {
    let done = 0;
    for (const row of rows) {
      try {
        if (await deps.transaction((unit) => work(unit, row))) done += 1;
      // eslint-disable-next-line actionspace/no-empty-catch -- one mandate's failed step rolls back alone and stays owed to the next run; the line is the alert (`OBS-07`)
      } catch (error) {
        deps.logger.internal("mandate_tick_failed", {
          mandate_id: row.id,
          step,
          error_name: error instanceof Error ? error.name : "unknown",
        });
      }
    }
    return done;
  };

  const due = await deps.transaction(({ mandates }) => mandates.reviewsDue(now, MANDATE_TIMING.tick_batch));
  report.reviews_posted = await each(due, "review", async (unit, row) => {
    if (row.reviewDueAt === undefined || !(await unit.mandates.markReviewPosted(row.id, row.reviewDueAt))) return false;
    await unit.inbox.insert(
      mandateItem({
        kind: "mandate_review",
        refId: reviewRefOf(row),
        recipientSub: row.grantorSub,
        rendered: `Your mandate for ${row.definitionName} is due for review. Confirm it still holds, or revoke it.`,
        deadline: new Date(row.reviewDueAt.getTime() + MANDATE_TIMING.review_overdue_seconds * 1000),
        now,
      }),
    );
    return true;
  });

  const overdue = await deps.transaction(({ mandates }) =>
    mandates.reviewsOverdue(now, MANDATE_TIMING.review_overdue_seconds, MANDATE_TIMING.tick_batch),
  );
  report.reviews_overdue = await each(overdue, "review_overdue", async (unit, row) => {
    if (!(await unit.mandates.markReviewOverdue(row.id, now))) return false;
    const recipients = new Set([row.grantorSub]);
    for (const id of row.agentIds) {
      const sponsor = (await unit.agents.findAgent(id))?.sponsorSub;
      if (sponsor !== undefined) recipients.add(sponsor);
    }
    for (const recipient of [...recipients].sort()) {
      if (!(await unit.inbox.isKernelUser(recipient))) continue;
      const { row: item } = await unit.inbox.insert(
        mandateItem({
          kind: "mandate_review",
          refId: `${reviewRefOf(row)}:overdue:${recipient}`,
          recipientSub: recipient,
          rendered: `The review of the mandate for ${row.definitionName} has waited 14 days. It still stands until it ends.`,
          deadline: row.notAfter,
          now,
        }),
      );
      // `NTF-01`: the recipient is a subject this domain recorded, never input.
      await unit.inbox.stageNotification({
        recipientSub: recipient,
        kind: MANDATE_REVIEW_OVERDUE.name,
        stagingCapability: MANDATE_NAMES.tick_action,
        originSub: row.grantorSub,
        principalSub: MANDATE_NAMES.operator,
        correlationId: item.correlationId,
        recordType: "kernel.inbox_item",
        recordId: item.id,
        parameters: { definition_name: fitNotificationLabel(row.definitionName, MANDATE_DEFINITION_LABEL_MAX, "an agent") },
        idempotencyKey: `mandate_review_overdue:${reviewRefOf(row)}:${recipient}`,
        stagedAt: now,
        expiresAt: new Date(now.getTime() + MANDATE_REVIEW_OVERDUE.ttl_seconds * 1000),
      });
    }
    return true;
  });

  const day = dayStartOf(now);
  const digests = await deps.transaction(({ mandates }) => mandates.digestsDue(now, day, MANDATE_TIMING.tick_batch));
  report.digests_posted = await each(digests, "digest", async (unit, row) => {
    if (!(await unit.mandates.markDigestPosted(row.id, now))) return false;
    const date = day.toISOString().slice(0, 10);
    const { row: item } = await unit.inbox.insert(
      mandateItem({
        kind: "mandate_digest",
        refId: `${row.id}:${date}`,
        recipientSub: row.grantorSub,
        rendered: `Digest for ${date}: your mandate for ${row.definitionName} covers ${String(row.agentIds.length)} agent(s) until ${row.notAfter.toISOString().slice(0, 10)}.`,
        deadline: new Date(day.getTime() + 2 * 24 * 3600 * 1000),
        now,
      }),
    );
    await unit.inbox.stageNotification({
      recipientSub: row.grantorSub,
      kind: MANDATE_DIGEST.name,
      stagingCapability: MANDATE_NAMES.tick_action,
      originSub: row.grantorSub,
      principalSub: MANDATE_NAMES.operator,
      correlationId: item.correlationId,
      recordType: "kernel.inbox_item",
      recordId: item.id,
      parameters: { definition_name: fitNotificationLabel(row.definitionName, MANDATE_DEFINITION_LABEL_MAX, "an agent") },
      idempotencyKey: `mandate_digest:${row.id}:${date}`,
      stagedAt: now,
      expiresAt: new Date(now.getTime() + MANDATE_DIGEST.ttl_seconds * 1000),
    });
    return true;
  });
  return report;
}
