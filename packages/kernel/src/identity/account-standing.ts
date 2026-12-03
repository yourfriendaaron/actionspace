/**
 * The account-standing seam: whether the person a kernel subject names still
 * has an enabled account at the identity provider (`IDN-10`). The platform is
 * never the source of record for people, so a person disabled or deleted at
 * the provider must lose app access without an admin step here; the kernel
 * asks at every mint that names a person (`IDN-09`).
 *
 * The adopter supplies an `AccountDirectory` in its composition
 * (`configureKernelComposition({ accountDirectory })`), such as an adapter
 * under `adapters/`. The kernel wraps it in the gate
 * below, which owns the bound:
 *
 * - An `enabled` answer is reused for `ACCOUNT_STANDING_FRESH_MS`, and
 *   concurrent asks for one person share one call, so a refresh burst
 *   (`JWT-16`'s overlap siblings, one person on several apps) is one call.
 * - `disabled` and `absent` are never cached: they refuse at once.
 * - A provider that does not answer (timeout, throttling, a `5xx`, a missing
 *   permission) is never read as `disabled`: it refuses nothing and ends
 *   nothing. Within `ACCOUNT_STANDING_GRACE_MS` of the person's last `enabled`
 *   answer the mint goes ahead; past it the mint is `unavailable`, which the
 *   token endpoint answers `503` and an app's session survives (`IDN-09b`).
 *
 * So a disabled person's next mint is refused within the fresh window of the
 * disablement, and their app access ends within one access-token lifetime
 * after that (`JWT-05`). During a provider outage it ends within the grace
 * plus one access-token lifetime.
 *
 * The cache is per process and holds only subjects and timestamps, never a
 * claim or a token (`SEC-05`). So is the grace: a process that has not itself
 * seen the person enabled (a fresh start, another replica) has none, and
 * answers `unavailable` from the outage's first ask.
 */

import type { Logger } from "@yourfriendaaron/capability";

/** What the provider says of one account. */
export type AccountStanding = "enabled" | "disabled" | "absent";

/** The provider gave no answer that settles the account's standing. */
export class AccountDirectoryUnavailable extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "AccountDirectoryUnavailable";
  }
}

/**
 * The adopter's lookup at its identity provider. `provider` is a lower-case
 * name the log lines carry, such as `microsoft-graph`. `standing` answers
 * for the provider's stable subject (`KernelUserRow.idpSub`, `IDN-08`):
 * `absent` for an account the provider no longer holds. Anything that is not
 * a definite answer throws (`AccountDirectoryUnavailable` or any error);
 * it should stop when `signal` aborts.
 */
export interface AccountDirectory {
  provider: string;
  standing(idpSub: string, options: { signal: AbortSignal }): Promise<AccountStanding>;
  /**
   * The accounts holding `address` as one of their mail addresses, an alias
   * included, as the provider's own directory answers now: at most two, so a
   * caller that needs exactly one sees a second. `address` is lower case and
   * trimmed. Only the identity-assertion grant asks, and only when the
   * composition opts in (`IdentityAssertionConfig.aliasDomains`). Anything
   * that is not a definite answer throws, as `standing` does.
   */
  ownersOfAddress?(address: string, options: { signal: AbortSignal }): Promise<readonly AddressOwner[]>;
  /**
   * The account's display name as the provider's directory holds it, trimmed;
   * undefined when it holds none or no such account. The identity-assertion
   * grant asks for a person the kernel holds no name for, since an assertion
   * carries none. Anything that is not a definite answer throws.
   */
  displayNameOf?(idpSub: string, options: { signal: AbortSignal }): Promise<string | undefined>;
}

/** One account the directory says holds an address: its stable subject (`KernelUserRow.idpSub`) and standing. */
export interface AddressOwner {
  idpSub: string;
  enabled: boolean;
  /**
   * The address the account signs in to the kernel with, as the provider's
   * verifier stores it (`KernelUserRow.email`). The identity-assertion grant
   * creates a person who never signed in to the kernel only when it is
   * present, so their automatic grants match as at sign-in.
   */
  signInAddress?: string;
}

/** How long an `enabled` answer is reused. */
export const ACCOUNT_STANDING_FRESH_MS = 60_000;
/** How long after the last `enabled` answer a provider outage still lets a mint go ahead. */
export const ACCOUNT_STANDING_GRACE_MS = 30 * 60_000;
/** One ask's deadline: inside the web session's redemption deadline (`IDN-09b`). */
export const ACCOUNT_STANDING_DEADLINE_MS = 5_000;
/** The most people the gate remembers; the oldest are forgotten first. */
export const ACCOUNT_STANDING_MAX_ENTRIES = 10_000;

/** The gate's verdict for one mint. */
export type AccountVerdict = "enabled" | "refused" | "unavailable";

export interface AccountGate {
  readonly provider: string;
  verdict(idpSub: string): Promise<AccountVerdict>;
}

export interface AccountGateOptions {
  freshMs?: number;
  graceMs?: number;
  deadlineMs?: number;
  maxEntries?: number;
  /** Default `Date.now`. */
  now?: () => number;
}

/**
 * The gate the token endpoint asks (see the module comment for the bound).
 * `logger` takes `account_standing_unavailable` for each ask the provider did
 * not answer: the provider and the error's name, never its text.
 */
export function createAccountGate(directory: AccountDirectory, logger: Logger, options: AccountGateOptions = {}): AccountGate {
  const freshMs = options.freshMs ?? ACCOUNT_STANDING_FRESH_MS;
  const graceMs = options.graceMs ?? ACCOUNT_STANDING_GRACE_MS;
  const deadlineMs = options.deadlineMs ?? ACCOUNT_STANDING_DEADLINE_MS;
  const maxEntries = options.maxEntries ?? ACCOUNT_STANDING_MAX_ENTRIES;
  const now = options.now ?? Date.now;
  /** The last `enabled` answer per person, oldest first. */
  const lastEnabled = new Map<string, number>();
  const pending = new Map<string, Promise<AccountStanding>>();

  const remember = (idpSub: string, at: number): void => {
    lastEnabled.delete(idpSub);
    lastEnabled.set(idpSub, at);
    while (lastEnabled.size > maxEntries) {
      const oldest = lastEnabled.keys().next().value;
      if (oldest === undefined) break;
      lastEnabled.delete(oldest);
    }
  };

  const ask = (idpSub: string): Promise<AccountStanding> => {
    const shared = pending.get(idpSub);
    if (shared !== undefined) return shared;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const reason = new AccountDirectoryUnavailable(`account standing deadline of ${String(deadlineMs)} ms passed`);
        controller.abort(reason);
        reject(reason);
      }, deadlineMs);
    });
    // Called inside an async function, so a directory that throws before
    // returning a promise still settles the race and clears the timer.
    const asked = (async () => directory.standing(idpSub, { signal: controller.signal }))();
    const call = Promise.race([asked, deadline]).finally(() => {
      clearTimeout(timer);
      pending.delete(idpSub);
    });
    pending.set(idpSub, call);
    return call;
  };

  return {
    provider: directory.provider,
    async verdict(idpSub) {
      const seen = lastEnabled.get(idpSub);
      if (seen !== undefined && now() - seen < freshMs) return "enabled";
      let standing: AccountStanding;
      try {
        standing = await ask(idpSub);
        // An answer outside the type settles nothing.
        if (standing !== "enabled" && standing !== "disabled" && standing !== "absent") {
          throw new AccountDirectoryUnavailable("the directory answered outside its type");
        }
      } catch (error) {
        logger.internal("account_standing_unavailable", {
          provider: directory.provider,
          reason: error instanceof Error ? error.name : "unknown",
        });
        const last = lastEnabled.get(idpSub);
        return last !== undefined && now() - last < graceMs ? "enabled" : "unavailable";
      }
      if (standing === "enabled") {
        remember(idpSub, now());
        return "enabled";
      }
      lastEnabled.delete(idpSub);
      return "refused";
    },
  };
}
