/**
 * Every name the fixture's `funding` app puts on the wire, in the registry or
 * in the kernel: its app, scopes, roles, relations, resource types and
 * capabilities. Each waits on the director (ask list: new scope or capability
 * names), so each is a placeholder here and nowhere else. The domain is
 * `funding_grant`, never `grant`, which stays the word for authority.
 */
export const FUNDING_NAMES = {
  /** The app: its `kernel.app.name`, scope prefix, audit `app` and tool prefix (`MCP-02`). */
  app: "funding",
  label: "Funding",
  /** Its scopes, `<app>:<action>`. */
  scope_read: "funding:read",
  scope_hold: "funding:hold",
  scope_submit: "funding:submit",
  /** The scope the kernel's own service token carries to `on_confirm` (`SEC-30d`). */
  scope_settle: "funding:settle",
  /** Moving money through the payment port: a collection, a payout or a refund (`CAP-34`). */
  scope_money_move: "funding:money.move",
  /** A person's money records: a supplier payee and a purchase's delivery (`SEC-34`). */
  scope_money_record: "funding:money.record",
  /** The app's own drains on its tick: the money outcome and mitigation drains' scope (`ARCH-23`). */
  scope_reconcile: "funding:effects.reconcile",
  /** Its roles, `<app>.<tier>`. */
  role_finance_officer: "funding.finance_officer",
  role_grant_manager: "funding.grant_manager",
  role_requester: "funding.requester",
  /** The relations a funding grant's rows hold (`AUTHZ-10`). */
  relation_finance_officer: "finance_officer",
  relation_grant_manager: "grant_manager",
  relation_requester: "requester",
  /** Resource types, `<app>.<resource>`. */
  resource_funding_grant: "funding.funding_grant",
  resource_purchase_request: "funding.purchase_request",
  resource_hold: "funding.purchase_request_hold",
  /** A supplier the app may pay, recorded by a person (`SEC-34`). */
  resource_payee: "funding.payee",
  /** A purchase's delivery, recorded by the grant manager: a payout's payable record (`CAP-34a`). */
  resource_purchase_delivery: "funding.purchase_delivery",
  /** A cloud agent's money act staged for the finance officer (`CAP-30c`). */
  resource_money_act: "funding.money_act",
  /** One run of a drain on the app's tick. */
  resource_drain: "funding.drain",
  /** Capabilities. */
  read_funding_grant: "read_funding_grant",
  read_purchase_request: "read_purchase_request",
  submit_purchase_request: "submit_purchase_request",
  stage_hold: "stage_purchase_request_hold",
  settle_hold: "settle_purchase_request_hold",
  /** The money capabilities (journey J8, `CAP-34`): a person's records, then the three movements. */
  record_supplier_payee: "record_supplier_payee",
  record_purchase_delivery: "record_purchase_delivery",
  collect_match_contribution: "collect_match_contribution",
  pay_supplier: "pay_supplier",
  refund_match_contribution: "refund_match_contribution",
  /** Each money capability's own `on_confirm`, under `funding:settle` (`SEC-30d`). */
  settle_collect_match_contribution: "settle_collect_match_contribution",
  settle_pay_supplier: "settle_pay_supplier",
  settle_refund_match_contribution: "settle_refund_match_contribution",
  /** The tick's drains (`ARCH-23`): the money outcome drain (`CONN-22d`) and the mitigation drain (`CAP-31c`). */
  drain_money_outcomes: "drain_money_outcomes",
  drain_mitigations: "drain_mitigations",
  /** The payment port's provider name for the app's payment effects (`CONN-22`). */
  payments_provider: "payments",
  /** The business short name a payment's description and remittance begin with (`SEC-34b`). */
  business_short_name: "Funding",
  /** The service principal the app posts to the kernel's inbox under (`kernel.service_app_binding`). */
  service_sub: "svc_funding",
} as const;

/** `<app>.<capability>`: how an envelope and an agent definition name a capability. */
export function qualified(capability: string): string {
  return `${FUNDING_NAMES.app}.${capability}`;
}
