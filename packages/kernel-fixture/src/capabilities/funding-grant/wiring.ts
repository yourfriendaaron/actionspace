/**
 * The `funding` app composed with its money (journey J8): its registry with
 * the money capabilities and its tick's drains, the money checks its invoker
 * and held-effect drain take (`createMoneyChecks`, `CAP-31a`, `CAP-30g`), and
 * its effects port. A staged act reaches its confirmer through the kernel's
 * inbox; a payment effect reaches the payment port through
 * `fundingPaymentEffects` (`CONN-22`), and its answer reaches the money
 * row's watch, which `drain_money_outcomes` polls (`CONN-22d`). The money
 * tables are the memory store here and runtime-pg's in production; the
 * payment port is the scripted stand-in in every test.
 */
import { createMoneyChecks, withInboxEffects } from "@yourfriendaaron/capability";
import type { CapabilityRuntimePorts, EffectsPort, InboxPort, MitigationKernelPort, MoneyChecks, MoneyStore, PaymentProvider, Registry } from "@yourfriendaaron/capability";
import { createFundingGrantRegistry, holdInboxPost } from "./funding-grant.js";
import { FUNDING_MONEY_DOMAIN, fundingPaymentEffects, moneyActInboxPost } from "./money.js";
import { FUNDING_NAMES as N } from "./names.js";
import type { FundingGrantStore } from "./store.js";
import { defineDrainMitigations, defineDrainMoneyOutcomes, fundingMitigationSteps } from "./tick.js";
import type { FundingRefundAct } from "./tick.js";

export interface FundingMoneyApp {
  readonly registry: Registry;
  /** What the invoker takes as `money`, and the held-effect drain as `preDispatch`. */
  readonly checks: MoneyChecks;
  readonly effects: EffectsPort;
}

export function composeFundingMoneyApp(args: {
  store: FundingGrantStore;
  money: MoneyStore;
  provider: PaymentProvider;
  /**
   * The app's runtime ports: the money checks read on their `handles` and log
   * on their `logger`; the tick's drains reach the kernel through its
   * `agent_authority`, read when each runs.
   */
  ports: Pick<CapabilityRuntimePorts, "handles" | "logger" | "agent_authority">;
  inbox: InboxPort;
  /** Where every effect is staged and its outcome recorded. */
  app_effects: Pick<EffectsPort, "stage" | "record">;
  now: () => Date;
  newId: (prefix: string) => string;
  /**
   * `drain_mitigations` (`CAP-31c`): the kernel's `list_mandates` and
   * `open_mitigation_envelope`, and the refund run as the agent under its
   * mitigation envelope. Absent, the app's tick runs the money outcome drain alone.
   */
  mitigation?: { kernel: MitigationKernelPort; refund: FundingRefundAct };
}): FundingMoneyApp {
  const { ports } = args;
  const handles = ports.handles;
  if (handles === undefined) throw new Error("the funding app's money reads its tables on the app's handles");
  const registry = createFundingGrantRegistry({ store: args.store, now: args.now, newId: args.newId, money: { money: args.money, provider: args.provider } });
  const checks = createMoneyChecks({ app: N.app, store: args.money, handles, domain: FUNDING_MONEY_DOMAIN, registry, logger: ports.logger });
  const payments = fundingPaymentEffects({ provider: args.provider, money: args.money, handles });
  const effects: EffectsPort = {
    ...withInboxEffects(
      {
        stage: (staged) => args.app_effects.stage(staged),
        record: async (recorded) => {
          await args.app_effects.record(recorded);
          // A payment that ended failed moved nothing: its money row ends failed (`CAP-30g`, `CONN-22`).
          if (recorded.outcome === "failed") await payments.failed(recorded.effect);
          // A sent payment's row learns the vendor's id; one whose answer was lost is reconciled (`CONN-22d`).
          if (recorded.outcome === "sent") {
            const vendor_ref = recorded.result?.["vendor_ref"];
            await payments.sent(recorded.effect, typeof vendor_ref === "string" ? vendor_ref : undefined);
          }
          if (recorded.outcome === "indeterminate") await payments.sent(recorded.effect);
        },
        sendOther: async (effect) => {
          if (effect.provider !== N.payments_provider) throw new Error(`the funding app sends no ${effect.provider} effect`);
          return payments.send(effect);
        },
      },
      { inbox: args.inbox, load: async ({ target, correlation_id }) => holdInboxPost(args.store, target, correlation_id) ?? moneyActInboxPost(args.store, target, correlation_id) },
    ),
    reconcile: (key) => payments.reconcile(key),
  };

  // --- The tick (`ARCH-23`).
  registry.define(
    defineDrainMoneyOutcomes(() => ({
      app: N.app,
      store: args.money,
      handles,
      domain: FUNDING_MONEY_DOMAIN,
      provider: args.provider,
      replay: (effect) => payments.send(effect),
      ...(ports.agent_authority === undefined ? {} : { ledger: ports.agent_authority.ledger }),
      inbox: args.inbox,
      logger: ports.logger,
      now: args.now,
      newId: args.newId,
    })),
  );
  const mitigation = args.mitigation;
  if (mitigation !== undefined) {
    const steps = fundingMitigationSteps({ store: args.store, money: args.money, provider: args.provider, handles, refund: mitigation.refund });
    registry.define(
      defineDrainMitigations(() => {
        const envelope = ports.agent_authority?.envelope;
        if (envelope === undefined) throw new Error("the funding app's mitigation drain ends its envelopes through the app's agent_authority");
        return { kernel: mitigation.kernel, envelope, inbox: args.inbox, steps, app: N.app, logger: ports.logger, now: args.now };
      }),
    );
  }
  return { registry, checks, effects };
}
