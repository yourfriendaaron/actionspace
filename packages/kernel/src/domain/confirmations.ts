// SECURITY: the one route by which a staged act is confirmed: a fresh step-up bound to a single-use challenge for the payload shown, `contracts/security.md` "Security-sensitive paths".
/**
 * Confirmation of a staged act (as-fsy.6, `SEC-30`). A confirmation reaches the kernel
 * by one route only: its own inbox page, under the signed-in person's
 * session, after a step-up sign-in at the identity provider
 * (`IDN-13a`, `identity/provider.ts` `stepUp`: `max_age=0`, `acr_values`) whose `acr`,
 * `auth_time` and `nonce` are checked by hand (`checkStepUp`), spending the
 * single-use challenge issued for the exact payload the page showed. No
 * capability, token or MCP client confirms: the kernel registers none that
 * does, so a call carrying an agent's or any client's token has nothing to
 * reach, and an agent-controlled `input_required` answer is just text.
 *
 * Refused, each with a fixed reason: a confirmer who is the cloud agent, is
 * no person, lacks the declared role, or is the requester under four-eyes;
 * a replayed (spent) challenge; an expired one (24 hours after the post); a
 * payload changed after display (the item reposted, or the page's hash not
 * the challenge's); a missing or failed step-up, a provider that reports no
 * `acr`, a step-up signed in as someone else; a provider that cannot be
 * reached. A refusal to confirm (the person declining) needs the session and
 * the challenge, never a step-up: it moves nothing.
 */

import type { AuditEnvelope } from "@yourfriendaaron/capability";
import { prefixedId } from "../id/ulid.js";
import { newRequestId } from "../ids.js";
import { STEP_UP_REQUIRED_CLAIMS, SignInRefused, SignInVerificationFailed, checkStepUp } from "../identity/provider.js";
import type { ProviderIdentity, ProviderTokenVerifier, StepUpRefusal } from "../identity/provider.js";
import type { KernelUserStore } from "../db/identity/users.js";
import { INBOX_NAMES, confirmerRefusal } from "./inbox.js";
import type { CloudAgentDirectory, ConfirmerRefusal, InboxItemRow, InboxStore, InboxTransaction } from "./inbox.js";

/** Every fixed reason a confirmation is refused; never a subject or a claim value (`SEC-05`, `JWT-08`). */
export type ConfirmationRefusal =
  | ConfirmerRefusal
  | StepUpRefusal
  | "not_found"
  | "not_open"
  | "challenge_replayed"
  | "challenge_expired"
  | "payload_changed"
  | "step_up_unconfigured"
  | "step_up_failed"
  | "step_up_claim_missing"
  | "step_up_subject_mismatch"
  | "identity_provider_unavailable";

/** A refusal raised inside the decision's transaction, so nothing it wrote commits. */
export class ConfirmationRefused extends Error {
  constructor(readonly reason: ConfirmationRefusal) {
    super(`the confirmation was refused: ${reason}`);
    this.name = "ConfirmationRefused";
  }
}

/** What the page shows: the person's own open item and the challenge for its current payload. */
export interface ConfirmationView {
  item: InboxItemRow;
  /** Absent when the item is resolved or its challenge has ended. */
  challengeId: string | undefined;
}

/** The item as its recipient sees it; `undefined` for anyone else (`404`, never `403`: `AUTHZ-` 404-over-403). */
export async function confirmationView(
  store: InboxStore,
  subject: string,
  inboxItemId: string,
  now: Date,
): Promise<ConfirmationView | undefined> {
  const item = await store.find(inboxItemId);
  if (item === undefined || item.recipientSub !== subject) return undefined;
  if (item.kind !== "staged_act" || item.status !== "open") return { item, challengeId: undefined };
  const challenge = await store.liveChallenge(item.id);
  const live = challenge !== undefined && challenge.expiresAt.getTime() > now.getTime() && challenge.payloadHash === item.payloadHash;
  return { item, challengeId: live ? challenge.id : undefined };
}

export interface DecideInput {
  inboxItemId: string;
  challengeId: string;
  /** The payload hash the page showed, carried by its form. */
  displayedHash: string;
  /** The session's subject; for a confirmation, also the step-up's. */
  subject: string;
  decision: "confirmed" | "refused";
  now: Date;
  correlationId: string;
}

/** The decision's audit row (`AUD-03`): the session is not a kernel token, so `jti` is null (`AUD-06` 6d). */
function decisionEnvelope(item: InboxItemRow, input: DecideInput, audit: { app: string; build_stamp: string }): AuditEnvelope {
  return {
    id: prefixedId("aud", input.now.getTime()),
    ts: input.now.toISOString(),
    app: audit.app,
    build_stamp: audit.build_stamp,
    action: input.decision === "confirmed" ? INBOX_NAMES.confirm_action : INBOX_NAMES.refuse_action,
    result: "success",
    surface: "ui",
    principal: { sub: input.subject, type: "user", jti: null },
    acting_for: { sub: input.subject, type: "user" },
    resource: { type: "kernel.inbox_item", id: item.id },
    request: { id: newRequestId(), correlation_id: input.correlationId },
    extra: {
      "kernel.app": item.app,
      "kernel.step_up": input.decision === "confirmed" ? "verified" : "not_required",
    },
  };
}

/**
 * Confirm or refuse one staged act, in one transaction: the item is the
 * person's and open, the challenge is this item's, unspent, unvoided and
 * unexpired, the page's hash is the challenge's and the item's, and, to
 * confirm, the person may confirm now. The challenge is spent and the item
 * resolved once each. Returns the resolved item, whose outcome the caller
 * delivers after commit; throws `ConfirmationRefused` otherwise.
 */
export async function decideStagedAct(
  transaction: InboxTransaction,
  directory: CloudAgentDirectory,
  input: DecideInput,
  audit: { app: string; build_stamp: string },
): Promise<InboxItemRow> {
  return transaction(async ({ store, audit: write }) => {
    const item = await store.find(input.inboxItemId);
    if (item === undefined || item.kind !== "staged_act" || item.recipientSub !== input.subject) {
      throw new ConfirmationRefused("not_found");
    }
    if (item.status !== "open") throw new ConfirmationRefused("not_open");
    const challenge = await store.findChallenge(input.challengeId);
    if (challenge === undefined || challenge.inboxItemId !== item.id) throw new ConfirmationRefused("not_found");
    if (challenge.spentAt !== undefined) throw new ConfirmationRefused("challenge_replayed");
    if (challenge.voidAt !== undefined) throw new ConfirmationRefused("payload_changed");
    if (challenge.expiresAt.getTime() <= input.now.getTime()) throw new ConfirmationRefused("challenge_expired");
    if (challenge.payloadHash !== input.displayedHash || item.payloadHash !== input.displayedHash) {
      throw new ConfirmationRefused("payload_changed");
    }
    if (input.decision === "confirmed") {
      // Checked again here: a role revoked since the post confirms nothing.
      const refused = await confirmerRefusal(store, directory, item, input.subject);
      if (refused !== undefined) throw new ConfirmationRefused(refused);
    }
    // The item's row before its challenge's, the order a repost and a lapse
    // take them in; a challenge spent or voided by then takes the resolve back.
    if (!(await store.resolve(item.id, input.decision, input.subject, input.now))) {
      throw new ConfirmationRefused("not_open");
    }
    if (!(await store.spendChallenge(challenge.id, input.subject, input.now))) {
      throw new ConfirmationRefused("challenge_replayed");
    }
    await write(decisionEnvelope(item, input, audit));
    const resolved = await store.find(item.id);
    if (resolved === undefined) throw new ConfirmationRefused("not_found");
    return resolved;
  });
}

export interface StepUpCheckDeps {
  /** The provider port's verifier (`identity/provider.ts`). */
  verify: ProviderTokenVerifier;
  /** The provider's accepted `acr` values; absent, no step-up is configured and every confirmation is refused. */
  acceptedAcr: readonly string[] | undefined;
  users: Pick<KernelUserStore, "findByExternalSubject">;
  /** The kernel's clock at the check: a login is never later than it, less the skew. */
  now: Date;
}

/**
 * Whether a step-up's ID token proves a fresh login, at an accepted context,
 * by the person the confirmation is for. `undefined` when it does.
 */
export async function stepUpRefusal(
  deps: StepUpCheckDeps,
  idToken: string,
  expected: { nonce: string; startedAt: Date; subject: string },
): Promise<ConfirmationRefusal | undefined> {
  if (deps.acceptedAcr === undefined || deps.acceptedAcr.length === 0) return "step_up_unconfigured";
  let identity: ProviderIdentity;
  try {
    identity = await deps.verify(idToken, { requiredClaims: STEP_UP_REQUIRED_CLAIMS });
  } catch (error) {
    if (error instanceof SignInVerificationFailed) {
      if (error.signInReason === "jwks_unavailable") return "identity_provider_unavailable";
      if (error.signInReason === "step_up_claim_missing") return "step_up_claim_missing";
    }
    if (error instanceof SignInRefused || error instanceof SignInVerificationFailed) return "step_up_failed";
    throw error;
  }
  const refused = checkStepUp(identity, {
    nonce: expected.nonce,
    startedAt: expected.startedAt,
    acceptedAcr: deps.acceptedAcr,
    now: deps.now,
  });
  if (refused !== undefined) return refused;
  // The step-up proves this person: the provider subject must map to the session's kernel subject (`IDN-08`).
  const user = await deps.users.findByExternalSubject(identity.idpSub);
  if (user === undefined || user.subject !== expected.subject) return "step_up_subject_mismatch";
  return undefined;
}
