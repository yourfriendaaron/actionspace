/**
 * The `funding` app as the kernel knows it: its scopes, its roles and the
 * capabilities the kernel reads a hold's confirmation from (`CAP-30c`). The
 * kernel checks an inbox post against the stage capability's declaration
 * and delivers the outcome to its `on_confirm` capability over the REST
 * binding named here.
 */
import type { KernelAppDefinition, KnownCapability } from "@yourfriendaaron/kernel/identity/app-definition";
import { FUNDING_NAMES as N } from "./names.js";

/** Each money capability, its title and its on-confirm. */
const MONEY = [
  [N.collect_match_contribution, "Collect a match contribution", N.settle_collect_match_contribution],
  [N.pay_supplier, "Pay a supplier", N.settle_pay_supplier],
  [N.refund_match_contribution, "Refund a match contribution", N.settle_refund_match_contribution],
] as const;

export const FUNDING_APP: KernelAppDefinition = {
  name: N.app,
  label: N.label,
  scopes: [N.scope_read, N.scope_hold, N.scope_submit, N.scope_settle, N.scope_money_move, N.scope_money_record, N.scope_reconcile],
  roles: [
    { name: N.role_finance_officer, label: "finance officer", scopes: [N.scope_read, N.scope_hold, N.scope_money_move, N.scope_money_record] },
    { name: N.role_grant_manager, label: "grant manager", scopes: [N.scope_read, N.scope_hold, N.scope_money_record] },
    { name: N.role_requester, label: "purchase requester", scopes: [N.scope_submit] },
  ],
  capabilities: [
    { name: N.read_funding_grant, title: "Read a funding grant", action: `${N.app}.${N.read_funding_grant}`, requiredScope: N.scope_read, sideEffects: ["read"], agentTool: true },
    { name: N.read_purchase_request, title: "Read a purchase request", action: `${N.app}.${N.read_purchase_request}`, requiredScope: N.scope_read, sideEffects: ["read"], agentTool: true },
    { name: N.submit_purchase_request, title: "Submit a purchase request", action: `${N.app}.${N.submit_purchase_request}`, requiredScope: N.scope_submit, sideEffects: ["write"] },
    {
      name: N.stage_hold,
      title: "Hold a purchase request",
      action: `${N.app}.${N.stage_hold}`,
      requiredScope: N.scope_hold,
      sideEffects: ["write"],
      agentTool: true,
      confirmation: { confirmer_role: N.role_grant_manager, four_eyes: true, on_confirm: N.settle_hold },
    },
    {
      name: N.settle_hold,
      title: "Settle a purchase request hold",
      action: `${N.app}.${N.settle_hold}`,
      requiredScope: N.scope_settle,
      sideEffects: ["write"],
      rest: { method: "POST", path: "/v1/purchase-request-holds/settle" },
    },
    // Journey J8's money (`CAP-34`): each movement staged for the finance officer outside a mandate's bounds, with its own on-confirm.
    ...MONEY.flatMap(([name, title, settle]) => [
      {
        name,
        title,
        action: `${N.app}.${name}`,
        requiredScope: N.scope_money_move,
        sideEffects: ["write", "external"],
        agentTool: true,
        confirmation: { confirmer_role: N.role_finance_officer, four_eyes: false, on_confirm: settle },
      } satisfies KnownCapability,
      {
        name: settle,
        title: `Settle a staged ${title.toLowerCase()}`,
        action: `${N.app}.${settle}`,
        requiredScope: N.scope_settle,
        sideEffects: ["write"],
        rest: { method: "POST", path: `/v1/money-acts/${name.replace(/_/g, "-")}/settle` },
      } satisfies KnownCapability,
    ]),
    { name: N.record_supplier_payee, title: "Record a supplier payee", action: `${N.app}.${N.record_supplier_payee}`, requiredScope: N.scope_money_record, sideEffects: ["write"] },
    { name: N.record_purchase_delivery, title: "Record a purchase's delivery", action: `${N.app}.${N.record_purchase_delivery}`, requiredScope: N.scope_money_record, sideEffects: ["write"] },
    // The tick's drains, under the app's service principal (`ARCH-23`).
    { name: N.drain_money_outcomes, title: "Run the money outcome drain", action: `${N.app}.${N.drain_money_outcomes}`, requiredScope: N.scope_reconcile, sideEffects: ["write", "external"] },
    { name: N.drain_mitigations, title: "Run the mitigation drain", action: `${N.app}.${N.drain_mitigations}`, requiredScope: N.scope_reconcile, sideEffects: ["write"] },
  ],
};
