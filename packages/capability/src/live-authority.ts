/**
 * Whether a mandate stands (`IDN-15`, `CAP-31`, `CAP-31b`): the one
 * TypeScript reader. A mandate stands only while its state is `active` (or
 * it was replaced by an active replacement no wider than the envelope), and
 * `not_before <= at < not_after`. A mandate past `not_after` does not stand
 * at any reader, even while its state still reads `active` because the
 * kernel tick has not yet marked it expired.
 *
 * The kernel's SQL readers ask the same question of `kernel.mandate_stands(m,
 * at)` (`packages/kernel/migrations/0017_mandate_stands.sql`), which covers
 * state, `not_before` and `not_after`; a replacement's standing needs the
 * capabilities' policies and is decided here alone. A test pins the two to
 * the same answers over the same rows.
 *
 * Mitigation asks another question, whether a mandate has ended for good
 * (`mandateEnded`), and a mitigation envelope's acts run after `not_after`
 * (`CAP-31c`): `liveAuthorityVerdict` exempts it before reading standing.
 *
 * `liveAuthorityVerdict` is the one live authority check: admission,
 * dispatch, the held-effect drain, a model round and a ledger reserve each
 * call it and map its refusal to their own answer.
 */
import { accountableRolesOf } from "./agent-ports.js";
import type { BoundsComparison, CoveredEntry, EnvelopeIntrospection, EnvelopeMitigation, MandatePolicy, MandateState } from "./agent-ports.js";

/** The fields standing turns on, of a kernel row or an introspected mandate. */
export interface MandateRowWindow {
  readonly state: MandateState;
  readonly not_before: Date;
  readonly not_after: Date;
}

/** `IDN-15`: active, begun and not past `not_after` at `at`; what a reader of a mandate row asks, as `kernel.mandate_stands` does in SQL. */
export function mandateStands(mandate: MandateRowWindow, at: Date): boolean {
  const now = at.getTime();
  return mandate.state === "active" && mandate.not_before.getTime() <= now && now < mandate.not_after.getTime();
}

/**
 * A mandate that will never stand again: it neither stands at `at` nor is an
 * active one waiting for its `not_before`. A chain whose every mandate has
 * ended owes its mitigation (`CAP-31c`); a replacement not yet begun still
 * carries the chain's liabilities (`IDN-15b`).
 */
export function mandateEnded(mandate: MandateRowWindow, at: Date): boolean {
  return !mandateStands(mandate, at) && !(mandate.state === "active" && at.getTime() < mandate.not_before.getTime());
}

/** Whether a mandated envelope stands on its mandate now, and under which entries. */
export type MandateStanding =
  | { readonly kind: "standing"; readonly mandate_id: string; readonly entries: readonly CoveredEntry[] }
  | { readonly kind: "refused"; readonly reason: "mandate_not_started" | "mandate_inactive" | "replaced_wider" };

/** The `mandate_policy` of each capability this app runs, by its registry name. */
export type MandatePolicies = (name: string) => MandatePolicy | undefined;

/**
 * `CAP-30`, `CAP-31b`: a mandated envelope stands while its mandate is
 * active, begun and not past `not_after`. A replaced one stands under its
 * active replacement only while every entry of this app compares `narrower`
 * or `equal`: an entry the replacement adds is wider, one it drops narrower,
 * and a capability whose policy this app cannot read incomparable. Another
 * app's entries are that app's to compare when the agent next acts there.
 * The window read is the envelope's own mandate's, which bounds the envelope
 * (it expires at that `not_after`); the replacement's state is the kernel's
 * reading of it, an active one past its own `not_after` reading `expired`.
 */
export function mandateStanding(
  introspection: Pick<EnvelopeIntrospection, "mandate" | "entries">,
  at: Date,
  app: string,
  policies: MandatePolicies,
): MandateStanding {
  const mandate = introspection.mandate;
  if (mandate === undefined) return { kind: "refused", reason: "mandate_inactive" };
  if (mandate.not_before * 1000 > at.getTime()) return { kind: "refused", reason: "mandate_not_started" };
  // Past `not_after` nothing stands, whatever state the tick has yet to write; a window it cannot read stands for nothing either.
  if (!(at.getTime() < mandate.not_after * 1000)) return { kind: "refused", reason: "mandate_inactive" };
  const own = introspection.entries ?? [];
  if (mandate.state === "active") return { kind: "standing", mandate_id: mandate.id, entries: own };
  const replacement = mandate.replacement;
  if (mandate.state !== "replaced" || replacement === undefined || replacement.state !== "active") {
    return { kind: "refused", reason: "mandate_inactive" };
  }
  const prefix = `${app}.`;
  const mine = (entries: readonly CoveredEntry[]) => new Map(entries.filter((e) => e.capability.startsWith(prefix)).map((e) => [e.capability, e]));
  const before = mine(own);
  for (const [capability, next] of mine(replacement.entries)) {
    const prior = before.get(capability);
    const policy = policies(capability.slice(prefix.length));
    const comparison: BoundsComparison = prior === undefined || policy === undefined ? "wider" : safeCompare(policy, prior.bounds, next.bounds);
    if (comparison !== "narrower" && comparison !== "equal") return { kind: "refused", reason: "replaced_wider" };
  }
  return { kind: "standing", mandate_id: replacement.id, entries: replacement.entries };
}

/** A comparison that throws is no comparison: the envelope ends rather than stands. */
function safeCompare(policy: MandatePolicy, old: CoveredEntry["bounds"], next: CoveredEntry["bounds"]): BoundsComparison {
  try {
    return policy.compare(old, next);
  } catch {
    return "incomparable";
  }
}

/** Where the live check runs: step 3 admission, step 7b dispatch (and the held-effect drain), a model round, a ledger reserve. */
export type LiveAuthorityPoint = "admit" | "dispatch" | "round" | "reserve";

/** Why the live check refused; each caller maps it to its own answer (a 503, a hold, a task end, a 403). */
export type LiveAuthorityRefusal =
  | "envelope_inactive"
  | "mandate_not_started"
  | "mandate_inactive"
  | "replaced_wider"
  | "agent_paused"
  | "requester_demoted";

export type LiveAuthorityVerdict =
  | {
      readonly kind: "pass";
      /** Mandated and not mitigation: the mandate the envelope stands on now and its entries. */
      readonly standing?: Extract<MandateStanding, { kind: "standing" }>;
      /** A mitigation envelope, exempt from pause, mandate end and demotion at admit and dispatch (`CAP-31c`). */
      readonly mitigation?: EnvelopeMitigation;
    }
  | { readonly kind: "refused"; readonly reason: LiveAuthorityRefusal };

/** What an envelope point expects of the introspection it was handed. */
export interface EnvelopeAuthorityExpectation {
  readonly at: Date;
  /** The agent the call names; undefined when the token names none (an app's derived token), so any agent's envelope matches. */
  readonly agent_sub: string | undefined;
  readonly envelope_id: string;
  readonly point: Exclude<LiveAuthorityPoint, "reserve">;
  /** The running app and its mandate policies: a replaced mandate is compared by them alone, and with either missing never stands. */
  readonly app?: string;
  readonly policies?: MandatePolicies;
}

/** A ledger reserve's mandate row: undefined when the reserve names a mandate the ledger cannot find. */
export interface ReserveAuthoritySubject {
  readonly mandate: (MandateRowWindow & { readonly agent_ids: readonly string[] }) | undefined;
}

export interface ReserveAuthorityExpectation {
  readonly at: Date;
  readonly agent_sub: string;
  readonly point: "reserve";
  /**
   * A mitigation refund under a mitigation envelope (`CAP-18c`, `CAP-31c`):
   * the mandate's end is waived (its `not_after`, and the expiry or
   * revocation it ended by), never its start or the agent's membership.
   */
  readonly mitigation?: boolean;
}

/**
 * The one live authority check (`CAP-30`, `IDN-14`, `IDN-15`, `CAP-31c`).
 * At an envelope point it decides, in order, each refusal the first that
 * applies:
 *
 * 1. The envelope inactive, another envelope or agent than expected, or past
 *    its `exp`: `envelope_inactive`. A confused or stale kernel answer never
 *    acts.
 * 2. Dispatch only: an own-account envelope, which causes no outward act
 *    (`SEC-21f`): `envelope_inactive`.
 * 3. Mandated, not a mitigation: the mandate's standing (`mandateStanding`);
 *    a replacement with no app or policies to compare by never stands.
 * 4. A pause: `agent_paused`.
 * 5. Admit and dispatch only: a demoted accountable person
 *    (`requester_demoted`). A round leaves demotion to the acts, which
 *    admission refuses, so the agent can say what it could not finish.
 *
 * A mitigation envelope is exempt from 3 to 5 at admit and dispatch: it
 * cleans up after its mandate through a pause, the mandate's end and its
 * grantor's demotion. A mitigation runs no model round, so a round holds it
 * to every check.
 *
 * At `reserve` the subject is the ledger's mandate row, and the check is
 * standing (`mandateStands`) and the agent's membership in it (`CAP-18b`);
 * a mitigation refund's asks only that the mandate was signed and began
 * (`CAP-18c`).
 */
export function liveAuthorityVerdict(subject: ReserveAuthoritySubject, expected: ReserveAuthorityExpectation): LiveAuthorityVerdict;
export function liveAuthorityVerdict(introspection: EnvelopeIntrospection, expected: EnvelopeAuthorityExpectation): LiveAuthorityVerdict;
export function liveAuthorityVerdict(
  subject: ReserveAuthoritySubject | EnvelopeIntrospection,
  expected: ReserveAuthorityExpectation | EnvelopeAuthorityExpectation,
): LiveAuthorityVerdict {
  if (expected.point === "reserve") {
    const mandate = (subject as ReserveAuthoritySubject).mandate;
    const inForce =
      mandate !== undefined &&
      (expected.mitigation === true
        ? mandate.state !== "draft" && mandate.not_before.getTime() <= expected.at.getTime()
        : mandateStands(mandate, expected.at));
    const stands = inForce && mandate.agent_ids.includes(expected.agent_sub);
    return stands ? { kind: "pass" } : { kind: "refused", reason: "mandate_inactive" };
  }
  const introspection = subject as EnvelopeIntrospection;
  const { at, point } = expected;
  if (
    !introspection.active ||
    introspection.envelope_id !== expected.envelope_id ||
    (expected.agent_sub !== undefined && introspection.agent_sub !== expected.agent_sub) ||
    introspection.exp * 1000 <= at.getTime()
  ) {
    return { kind: "refused", reason: "envelope_inactive" };
  }
  if (point === "dispatch" && introspection.mode === "own_account") return { kind: "refused", reason: "envelope_inactive" };
  const mitigation = introspection.mode === "mandated" && point !== "round" ? introspection.mitigation : undefined;
  let standing: Extract<MandateStanding, { kind: "standing" }> | undefined;
  if (introspection.mode === "mandated" && mitigation === undefined) {
    if (introspection.mandate?.state === "replaced" && (expected.app === undefined || expected.policies === undefined)) {
      return { kind: "refused", reason: "mandate_inactive" };
    }
    const read = mandateStanding(introspection, at, expected.app ?? "", expected.policies ?? (() => undefined));
    if (read.kind === "refused") return { kind: "refused", reason: read.reason };
    standing = read;
  }
  if (mitigation !== undefined) return { kind: "pass", mitigation };
  if (introspection.paused) return { kind: "refused", reason: "agent_paused" };
  if (point !== "round" && isDemoted(introspection)) return { kind: "refused", reason: "requester_demoted" };
  return standing === undefined ? { kind: "pass" } : { kind: "pass", standing };
}

/** A role the request or mandate relied on that the accountable person no longer holds (CONTRACT-NOTES 2). */
export function isDemoted(
  envelope: Pick<EnvelopeIntrospection, "required_roles" | "requester_roles" | "accountable_roles">,
): boolean {
  const held = new Set(accountableRolesOf(envelope));
  return envelope.required_roles.some((role) => !held.has(role));
}
