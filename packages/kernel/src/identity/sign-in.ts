/**
 * Sign-in: a verified provider token becomes the kernel's person. The kernel
 * subject is minted on first sight of the provider's stable subject and never
 * moved (`IDN-08`); the upsert refreshes only informational fields.
 *
 * A kernel signs people in through its organisation's identity provider and
 * nothing else (`IDN-10`), so `createSignIn` refuses to build without one: a
 * kernel composed with no provider does not start.
 */

import { prefixedId } from "../id/ulid.js";
import { KERNEL_CONFIG_ERROR, KernelConfigError } from "./policy.js";
import { SignInRefused, SignInSessionFailed } from "./provider.js";
import { freshLoginShortfall } from "./session-cutoff.js";
import type { ProviderIdentity, ProviderTokenVerifier, SignInRefusal } from "./provider.js";
import type { KernelUserStore } from "../db/identity/users.js";

export interface SignInResult {
  subject: string;
  email: string;
  displayName: string | undefined;
  /** True the first time this external identity is seen (`IDN-08`'s upsert). */
  created: boolean;
}

export interface SignInDeps {
  verify: ProviderTokenVerifier;
  users: KernelUserStore;
  now?: () => Date;
  /**
   * Records a policy refusal (`AUD-03`). A throw becomes `refusal_audit_failed`;
   * the person is refused either way.
   */
  onRefused?: (refusal: SignInRefusal, correlationId?: string) => Promise<void>;
  /**
   * Runs after the upsert, on every successful sign-in, so work owed to a
   * person (an invite's grant) made after a first sign-in is done at the next
   * and a failed run is retried. Fails closed: the sign-in is refused rather
   * than minting a token without what it promised.
   */
  onSignedIn?: (
    user: {
      subject: string;
      email: string;
      created: boolean;
    },
    correlationId?: string,
  ) => Promise<void>;
}

/** `correlationId` (`ERR-02`) reaches the refusal and `onSignedIn` audit rows. Logs nothing itself. */
export async function signInWithProviderToken(
  deps: SignInDeps,
  token: string,
  correlationId?: string,
): Promise<SignInResult> {
  let identity: ProviderIdentity;
  try {
    identity = await deps.verify(token);
  } catch (error) {
    if (error instanceof SignInRefused && deps.onRefused !== undefined) {
      try {
        await deps.onRefused(error.refusal, correlationId);
      } catch (auditError) {
        // The original cause is carried, never logged.
        throw new SignInSessionFailed("refusal_audit_failed", auditError);
      }
    }
    throw error;
  }
  const seenAt = (deps.now ?? (() => new Date()))();
  // SECURITY (`IDN-10a`): after the person's cut-off, a provider whose adapter
  // declares it can prove a fresh login must show one; refused before the
  // upsert, so a refused sign-in writes and redeems nothing.
  if (deps.verify.freshLogin === true) {
    let known: Awaited<ReturnType<KernelUserStore["findByExternalSubject"]>>;
    try {
      known = await deps.users.findByExternalSubject(identity.idpSub);
    } catch (error) {
      throw new SignInSessionFailed("lookup_failed", error);
    }
    const shortfall = freshLoginShortfall(known, identity.authTime, seenAt);
    if (shortfall !== undefined) throw new SignInSessionFailed(`fresh_login_${shortfall}`, undefined);
  }
  let upserted: Awaited<ReturnType<KernelUserStore["upsertByExternalSubject"]>>;
  try {
    upserted = await deps.users.upsertByExternalSubject({
      idpSub: identity.idpSub,
      // Stored trimmed: every comparison with an invite's address reads it as is.
      email: identity.email.trim(),
      displayName: identity.displayName,
      newSubject: prefixedId("usr", seenAt.getTime()),
      seenAt,
    });
  } catch (error) {
    throw new SignInSessionFailed("upsert_failed", error);
  }
  const { row, created } = upserted;
  // SECURITY: anything granted is on the subject the store returned for the verified stable subject.
  if (deps.onSignedIn !== undefined) {
    try {
      await deps.onSignedIn({ subject: row.subject, email: row.email, created }, correlationId);
    } catch (error) {
      throw new SignInSessionFailed("invite_redeem_failed", error);
    }
  }
  return { subject: row.subject, email: row.email, displayName: row.displayName, created };
}

/** A provider token in, the signed-in person out. */
export type EstablishSession = (idToken: string, correlationId?: string) => Promise<SignInResult>;

/**
 * The composition's sign-in. Refuses without a provider (`IDN-10`): there is
 * no built-in one to fall back to.
 */
export function createSignIn(
  deps: Omit<SignInDeps, "verify"> & { provider: ProviderTokenVerifier | undefined },
): EstablishSession {
  const { provider, ...rest } = deps;
  if (typeof provider !== "function") {
    throw new KernelConfigError(
      `${KERNEL_CONFIG_ERROR}: no identity provider is configured; a kernel signs people in only through one (IDN-10)`,
    );
  }
  return (idToken, correlationId) => signInWithProviderToken({ ...rest, verify: provider }, idToken, correlationId);
}
