/**
 * The `kernel.inbox` effects provider (as-fsy.6, `CAP-30c`): how a staged act reaches
 * its confirmer. A capability whose descriptor declares `confirmation` writes
 * the staged act as the app's own record and calls
 * `ctx.dispatch({ provider: "kernel.inbox", target: <staged act id>, idempotency_key })`.
 * After commit, step 7b runs the dispatch check and hands the effect to the
 * app's `EffectsPort`; this wrapper routes provider `kernel.inbox` to
 * `InboxPort.post`, loading the `InboxItemPost` from the staged act's record.
 * So a post passes the same live check as every other effect: a demoted
 * requester's agent stages nothing that reaches anyone.
 *
 * ```ts
 * // src/server.ts, the composition root
 * const effects = withInboxEffects({ stage, record, sendOther }, {
 *   inbox: agentAuthority.inbox,
 *   load: ({ target }) => stagedActs.inboxPost(target),
 * });
 * ```
 *
 * The post is idempotent on (app, kind, ref_id) at the kernel, so a retry of
 * an `indeterminate` send posts once.
 */
import type { InboxItemPost, InboxPort } from "./agent-ports.js";
import type { EffectContext, EffectResult, ExternalEffect } from "./invocation-context.js";
import type { EffectsPort } from "./ports.js";

/** The provider name a staging capability dispatches to. */
export const KERNEL_INBOX_PROVIDER = "kernel.inbox";

export interface InboxEffectsOptions {
  /** The kernel's inbox: `agent_authority.inbox`. */
  inbox: InboxPort;
  /**
   * The post for the staged act `target` names, read from the app's own
   * record. `undefined` when the app holds no such staged act: the send
   * fails, and nothing reaches the kernel.
   */
  load(args: { target: string; correlation_id: string }): Promise<InboxItemPost | undefined>;
}

/** The staged act named by an effect is not one the app holds, or its record names another. */
export class StagedActNotFound extends Error {
  constructor(readonly target: string) {
    super(`The staged act ${target} is not one this app holds.`);
    this.name = "StagedActNotFound";
  }
}

/**
 * Sends one `kernel.inbox` effect: loads the staged act's post from the
 * app's record and posts it. Called only from an `EffectsPort.send`, so it
 * runs inside step 7b, after the dispatch check.
 */
export async function sendKernelInboxEffect(
  effect: ExternalEffect,
  ctx: EffectContext,
  options: InboxEffectsOptions,
): Promise<EffectResult> {
  const post = await options.load({ target: effect.target, correlation_id: ctx.correlation_id });
  // The record vouches for the target (`SEC-21a`): a post naming another act is not this one.
  if (post === undefined || post.ref_id !== effect.target) throw new StagedActNotFound(effect.target);
  const posted = await options.inbox.post({ ...post, correlation_id: ctx.correlation_id });
  return { inbox_item_id: posted.inbox_item_id };
}

/** The app's own effect functions, which every provider but `kernel.inbox` keeps. */
export interface AppEffects {
  stage: EffectsPort["stage"];
  record: EffectsPort["record"];
  /** Sends an effect of any other provider. */
  sendOther(effect: ExternalEffect, ctx: EffectContext): Promise<EffectResult | void>;
}

/** The app's effects port with `kernel.inbox` routed to the kernel's inbox. */
export function withInboxEffects(app: AppEffects, options: InboxEffectsOptions): EffectsPort {
  return {
    stage: (args) => app.stage(args),
    record: (args) => app.record(args),
    async send(effect: ExternalEffect, ctx: EffectContext): Promise<EffectResult | void> {
      if (effect.provider === KERNEL_INBOX_PROVIDER) return sendKernelInboxEffect(effect, ctx, options);
      return app.sendOther(effect, ctx);
    },
  };
}
