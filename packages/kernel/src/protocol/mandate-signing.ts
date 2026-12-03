// SECURITY: the signing page's one door to a mandate: the grantor's view and the stepped-up signature, `contracts/security.md` "Security-sensitive paths".
/**
 * What the mandate signing page (`surfaces/mandate-sign.ts`) reaches of the
 * domain (as-8wp.3, `IDN-15a`): the grantor's own draft with its RFC 8785
 * bytes, the step-up check, and the signature, which spends the challenge in
 * one transaction. A refusal is an answer with a fixed reason, never a throw.
 */

import { MandateSigningRefused, mandateSigningView, signMandate } from "../domain/mandates.js";
import type { MandateRow, MandateSigningRefusal, MandateSigningView, MandateTransaction } from "../domain/mandates.js";
import type { ConfirmationRefusal } from "../domain/confirmations.js";

export type { ConfirmationRefusal } from "../domain/confirmations.js";
export type { MandateSigningRefusal, MandateSigningView } from "../domain/mandates.js";
export { signPathOf } from "../domain/mandates.js";

export type MandateSignResult = { ok: true; mandate: MandateRow } | { ok: false; reason: MandateSigningRefusal };

export interface MandateSigning {
  /** The draft as its grantor sees it; `undefined` for anyone else. */
  view(subject: string, mandateId: string): Promise<MandateSigningView | undefined>;
  /** The step-up's by-hand check; `undefined` when it holds. */
  stepUp(idToken: string, expected: { nonce: string; startedAt: Date; subject: string }): Promise<ConfirmationRefusal | undefined>;
  /** Signs the draft; throws only on a failure that is not a refusal. */
  sign(input: { mandateId: string; challengeId: string; displayedHash: string; subject: string; correlationId: string }): Promise<MandateSignResult>;
}

export interface MandateSigningDeps {
  transaction: MandateTransaction;
  /** The step-up check (`domain/confirmations.ts` `stepUpRefusal`), over the provider's verifier and accepted `acr`. */
  stepUp(idToken: string, expected: { nonce: string; startedAt: Date; subject: string }): Promise<ConfirmationRefusal | undefined>;
  /** The kernel's review cadence in days (`mandate_review_days`). */
  reviewDays: () => number;
  app: string;
  build_stamp: string;
  now: () => Date;
}

export function createMandateSigning(deps: MandateSigningDeps): MandateSigning {
  return {
    view: (subject, mandateId) => {
      const now = deps.now();
      return deps.transaction(({ mandates }) => mandateSigningView(mandates, subject, mandateId, now));
    },
    stepUp: (idToken, expected) => deps.stepUp(idToken, expected),
    async sign(input) {
      try {
        const mandate = await signMandate(
          deps.transaction,
          { ...input, now: deps.now(), reviewDays: deps.reviewDays() },
          { app: deps.app, build_stamp: deps.build_stamp },
        );
        return { ok: true, mandate };
      } catch (error) {
        if (error instanceof MandateSigningRefused) return { ok: false, reason: error.reason };
        throw error;
      }
    },
  };
}
