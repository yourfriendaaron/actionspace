/**
 * `confirmation-stages-inbox` (`CAP-30c`): a capability that declares
 * `confirmation` dispatches a `kernel.inbox` effect for its staged act from
 * its handler, inline or declared in the same file; one that posts nothing,
 * dispatches to another provider or whose handler is imported is reported.
 */

import rule from "../../src/eslint/rules/confirmation-stages-inbox.js";
import { capabilityFile, tester } from "./tester.js";

const staging = (handler: string, extra = "") => `
  ${extra}
  registry.define({
    name: "stage_hold",
    required_scope: "funding:hold",
    side_effects: ["write"],
    confirmation: { confirmer_role: "funding.grant_manager", four_eyes: true, on_confirm: "settle_hold" },
    handler: ${handler},
  });
`;

const dispatching = `async (input, ctx) => {
  const stored = holds.insert(input);
  await ctx.dispatch({ provider: KERNEL_INBOX_PROVIDER, target: stored.id, idempotency_key: \`inbox:\${stored.id}\` });
  return { hold_id: stored.id };
}`;

tester.run("confirmation-stages-inbox", rule, {
  valid: [
    { code: staging(dispatching), filename: capabilityFile },
    { code: staging(dispatching.replace("KERNEL_INBOX_PROVIDER", '"kernel.inbox"')), filename: capabilityFile },
    { code: staging(dispatching.replace("KERNEL_INBOX_PROVIDER", "names.KERNEL_INBOX_PROVIDER")), filename: capabilityFile },
    // A handler this file declares, above or below the descriptor.
    { code: staging("stageHold", `async function stageHold(input, ctx) { await ctx.dispatch({ provider: KERNEL_INBOX_PROVIDER, target: "h", idempotency_key: "k" }); }`), filename: capabilityFile },
    { code: `${staging("stageHold")}\nconst stageHold = ${dispatching};`, filename: capabilityFile },
    // No confirmation: nothing is staged.
    { code: `define({ name: "read_grant", handler: async () => ({}) });`, filename: capabilityFile },
    // A spread may carry the handler.
    { code: `define({ ...base, confirmation: { confirmer_role: "r", four_eyes: false, on_confirm: "s" } });`, filename: capabilityFile },
    // A test declares a confirmation to drive admission.
    { code: staging("async () => ({})"), filename: "/repo/apps/crm/test/admission.test.ts" },
    { code: staging("async (input, ctx) => { await ctx.dispatch({ provider: STAGED, target: 'h', idempotency_key: 'k' }); }"), filename: capabilityFile, options: [{ define: ["define"], providers: ["STAGED"] }] },
  ],
  invalid: [
    { code: staging("async (input) => ({ hold_id: holds.insert(input).id })"), filename: capabilityFile, errors: [{ messageId: "noInboxDispatch" }] },
    { code: staging(dispatching.replace("KERNEL_INBOX_PROVIDER", '"mailer"')), filename: capabilityFile, errors: [{ messageId: "noInboxDispatch" }] },
    // Posting to the inbox directly skips the dispatch check.
    { code: staging("async (input, ctx) => { await inbox.post({ ref_id: input.id }); }"), filename: capabilityFile, errors: [{ messageId: "noInboxDispatch" }] },
    { code: staging("stageHold", 'import { stageHold } from "./handlers.js";'), filename: capabilityFile, errors: [{ messageId: "handlerUnread" }] },
    { code: `define({ name: "stage_hold", confirmation: { confirmer_role: "r", four_eyes: false, on_confirm: "s" } });`, filename: capabilityFile, errors: [{ messageId: "handlerUnread" }] },
  ],
});
