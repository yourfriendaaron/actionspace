/**
 * Payees (`SEC-34`): the details hash is the SHA-256 of the RFC 8785
 * canonical bytes of `{ rail, currency, instrument_ref, display_name }`, and
 * the money checks' `preDispatch` refuses terminally, over the memory money
 * store, a payee whose hash differs from the mandate's snapshot and a payout
 * whose currency differs from its payee's (`SEC-34a`).
 */
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { Registry, createMemoryMoneyStore, createMoneyChecks, isPayeeResourceType, payeeDetailsHash } from "../src/index.js";
import type { EnvelopeIntrospection, PayeeDetails } from "../src/index.js";
import { captureLogger, createMemoryDomainHandles } from "../src/testing.js";
import { introspection } from "./agent-dispatch-helpers.js";
import { paySupplier } from "./money-fixture.js";

const SUPPLIER: PayeeDetails = { rail: "bank", currency: "GBP", instrument_ref: "ba_ref_001", display_name: "Supplier One" };
const EFFECT = { provider: "payments", target: "funding.purchase_delivery:dlv_1", idempotency_key: "bop:crm:funding.purchase_delivery:dlv_1:out" };

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

describe("payeeDetailsHash (SEC-34)", () => {
  it("is the SHA-256 hex of the RFC 8785 bytes of rail, currency, instrument_ref and display_name", async () => {
    const canonical = '{"currency":"GBP","display_name":"Supplier One","instrument_ref":"ba_ref_001","rail":"bank"}';
    await expect(payeeDetailsHash(SUPPLIER)).resolves.toBe(sha256(canonical));
    await expect(payeeDetailsHash(SUPPLIER)).resolves.toBe("e537eb3234ddde01c3817c5ca19239e0acae98c8553fda98efe81b7f162e89d8");
  });

  it("escapes a display name as RFC 8785 does: UTF-8 bytes, only the controls and quote escaped", async () => {
    const named = { ...SUPPLIER, display_name: 'Café "Ünïcode"   \u0007' };
    const canonical = `{"currency":"GBP","display_name":"Café \\"Ünïcode\\"   \\u0007","instrument_ref":"ba_ref_001","rail":"bank"}`;
    await expect(payeeDetailsHash(named)).resolves.toBe(sha256(canonical));
  });

  it("covers the four details and nothing else of the record", async () => {
    const base = await payeeDetailsHash(SUPPLIER);
    for (const changed of [{ rail: "card_link" as const }, { currency: "EUR" }, { instrument_ref: "ba_ref_002" }, { display_name: "Supplier Two" }]) {
      await expect(payeeDetailsHash({ ...SUPPLIER, ...changed })).resolves.not.toBe(base);
    }
    await expect(payeeDetailsHash({ ...SUPPLIER, payee_id: "pye_9", version: 7 } as PayeeDetails)).resolves.toBe(base);
  });

  it("names a domain's payee type <domain>.payee", () => {
    expect(isPayeeResourceType("funding.payee")).toBe(true);
    expect(isPayeeResourceType("funding.payee_note")).toBe(false);
  });
});

describe("the payee check before dispatch, over the memory money store (SEC-34a)", () => {
  async function world() {
    const logger = captureLogger();
    const store = createMemoryMoneyStore({ logger });
    const handles = createMemoryDomainHandles();
    const registry = new Registry();
    registry.define(paySupplier());
    const money = createMoneyChecks({ app: "crm", store, handles, domain: "funding", registry, logger });
    const inUnit = async <T>(work: (tx: { handle: unknown }) => Promise<T>): Promise<T> => {
      const unit = await handles.begin({ domain: "funding", read_only: false });
      const result = await work(unit);
      await unit.commit();
      return result;
    };
    const signed = await payeeDetailsHash(SUPPLIER);
    await inUnit(async (tx) => {
      await store.recordPayee(tx, { payee_id: "pye_1", write: { ...SUPPLIER, details_hash: signed } });
      await store.recordPayout(tx, {
        payout_id: "po_1",
        payable: { type: "funding.purchase_delivery", id: "dlv_1" },
        payee_id: "pye_1",
        operation_id: EFFECT.idempotency_key,
        amount_minor: 1_000,
        currency: "GBP",
      });
    });
    const envelope = (snapshot: string): EnvelopeIntrospection =>
      introspection({
        mode: "mandated",
        entries: [{ capability: "crm.pay_supplier", bounds: {}, targets: [{ resource_type: "funding.payee", id: "pye_1", snapshot_sha256: snapshot }], slots: [], mitigation: [] }],
      });
    const check = (snapshot: string) => money.preDispatch({ capability: "pay_supplier", effect: EFFECT, envelope: envelope(snapshot), correlation_id: "cor_1" });
    return { logger, store, money, inUnit, signed, check };
  }

  it("passes a payout to a payee as the mandate signed it", async () => {
    const w = await world();
    await expect(w.check(w.signed)).resolves.toEqual({ kind: "pass" });
    expect(w.logger.events("payout_held_payee_mismatch")).toEqual([]);
  });

  it("refuses terminally a payee the mandate does not name", async () => {
    const w = await world();
    const verdict = await w.money.preDispatch({ capability: "pay_supplier", effect: EFFECT, envelope: introspection({ mode: "mandated", entries: [] }), correlation_id: "cor_1" });
    expect(verdict).toEqual({ kind: "refused", reason: "payee_not_in_mandate" });
  });

  it("refuses terminally a payee changed after its payout was recorded, even for a person's payout", async () => {
    const w = await world();
    const changed = { ...SUPPLIER, instrument_ref: "ba_ref_002" };
    await w.inUnit(async (tx) => w.store.updatePayee(tx, { payee_id: "pye_1", expected_version: 1, write: { ...changed, details_hash: await payeeDetailsHash(changed) } }));
    await expect(w.money.preDispatch({ capability: "pay_supplier", effect: EFFECT, correlation_id: "cor_1" })).resolves.toEqual({ kind: "refused", reason: "payee_changed" });
  });

  it("passes every effect that is not a payout", async () => {
    const w = await world();
    await expect(w.money.preDispatch({ capability: "pay_supplier", effect: { ...EFFECT, provider: "mailer" }, correlation_id: "cor_1" })).resolves.toEqual({ kind: "pass" });
  });
});
