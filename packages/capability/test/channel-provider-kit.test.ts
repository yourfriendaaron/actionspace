/**
 * The channel kit is honest (`CNT-03`, `CNT-06`, `CNT-07`, `CNT-08`,
 * `CONN-20`, acceptance 5): `runChannelProviderKit` passes the scripted
 * stand-in on the kit's network and fails seven broken adapters, each by a
 * named check: a wrong status mapping, a fresh key per retry, no signature
 * check, an address in a thrown message, receipt dedupe on the message id
 * alone, a delivery id read from an unsigned header, and a contact's inbound
 * body in a log line.
 *
 * The stand-in on the kit's network is `createScriptedChannelProvider`'s
 * inbound side (its HMAC, tolerance and parse) with a send that asks the
 * kit's vendor over `fetchWithDeadline`, as a client's adapter does; each
 * broken adapter is that one with one fault.
 */
import { describe, expect, it } from "vitest";
import { OutboundCallFailed, fetchWithDeadline } from "../src/index.js";
import type { ChannelProvider, ChannelSendResult } from "../src/index.js";
import { CHANNEL_KIT_CHECKS, SCRIPTED_CHANNEL_HEADERS, createScriptedChannelProvider, runChannelProviderKit } from "../src/testing.js";
import type { ChannelKitCheckName, ChannelKitDeps, ChannelKitExchanges, ChannelKitReport, ScriptedInboundItem } from "../src/testing.js";

const SECRET = "channel-kit-test-signing-secret";
const API_KEY = "channel-kit-test-api-key";
const VENDOR = "https://vendor.example.test/v1/messages";
const NOW = new Date("2026-11-03T10:00:00.000Z");

type Fault = "status_mapping" | "fresh_key" | "no_signature" | "address_thrown" | "receipt_by_message" | "header_delivery_id" | "logs_inbound";

function standIn(fetch: typeof globalThis.fetch, deps: ChannelKitDeps, fault?: Fault): ChannelProvider {
  const scripted = createScriptedChannelProvider({ secret: SECRET, now: deps.now });
  return {
    name: scripted.name,
    channels: scripted.channels,
    async send(request, idempotency_key, { resolveAddress }): Promise<ChannelSendResult> {
      const to = await resolveAddress(request.contact_id, request.channel);
      if (to === undefined) return { outcome: "refused", reason: "other" };
      let response: Response;
      try {
        response = await fetchWithDeadline(VENDOR, {
          method: "POST",
          headers: {
            authorization: `Bearer ${API_KEY}`,
            "content-type": "application/json",
            "idempotency-key": fault === "fresh_key" ? globalThis.crypto.randomUUID() : idempotency_key,
          },
          body: JSON.stringify({ to, channel: request.channel, text: request.rendered.text }),
          deadlineMs: 50,
          retry: false,
          logger: deps.logger,
          target: "scripted_channel_send",
          fetch,
        });
      } catch (err) {
        if (err instanceof OutboundCallFailed && err.reason === "network") return { outcome: "unavailable" };
        if (fault === "address_thrown") throw new Error(`No answer from the vendor for ${to}.`);
        return { outcome: "timeout" };
      }
      const status = response.status;
      if (response.ok) return { outcome: "sent", provider_message_id: String(((await response.json()) as { id: unknown }).id) };
      const retry = Number(response.headers.get("retry-after"));
      const retry_after = Number.isInteger(retry) && retry > 0 ? { retry_after_seconds: retry } : {};
      if (status === 429 && fault === "status_mapping") return { outcome: "refused", reason: "other", status };
      if (status === 429 || status >= 500) return { outcome: "unavailable", status, ...retry_after };
      if (status === 400 || status === 413 || status === 422) return { outcome: "refused", reason: "content", status };
      return { outcome: "refused", reason: "other", status };
    },
    status: (id) => scripted.status(id),
    verifyInbound: async (request, at) =>
      fault === "no_signature" ? { ok: true, inbound: Object.freeze({ verified: true as const, request, verified_at: at }) } : scripted.verifyInbound(request, at),
    async parseInbound(inbound) {
      const items = await scripted.parseInbound(inbound);
      if (fault === "logs_inbound") for (const item of items) if (item.kind === "message") deps.logger.internal("inbound_arrived", { text: item.text });
      const header = inbound.request.headers[SCRIPTED_CHANNEL_HEADERS.delivery_id];
      return items.map((item) => {
        if (fault === "receipt_by_message" && item.kind === "receipt") return { ...item, delivery_id: item.provider_message_id };
        if (fault === "header_delivery_id" && header !== undefined) return { ...item, delivery_id: header };
        return item;
      });
    },
  };
}

const exchanges: ChannelKitExchanges = {
  accepted: (provider_message_id) => new Response(JSON.stringify({ id: provider_message_id }), { status: 201, headers: { "content-type": "application/json" } }),
  idempotencyKey: (request) => request.headers.get("idempotency-key") ?? undefined,
  inbound: (items, { signed_at }) => {
    const signer = createScriptedChannelProvider({ secret: SECRET, now: () => signed_at });
    const scripted = items.map((item): ScriptedInboundItem => (item.type === "receipt" ? item : { ...item, type: "message" }));
    return signer.inbound(scripted, { signed_at });
  },
  signs_timestamp: true,
  unsigned_headers: [SCRIPTED_CHANNEL_HEADERS.delivery_id],
};

function run(fault?: Fault): Promise<ChannelKitReport> {
  return runChannelProviderKit({ build: (fetch, deps) => standIn(fetch, deps, fault), exchanges, secrets: [SECRET, API_KEY], now: NOW, call_limit_ms: 2000 });
}

const failing = (report: ChannelKitReport): ChannelKitCheckName[] => report.checks.filter((check) => !check.ok).map((check) => check.name);

describe("runChannelProviderKit (acceptance 5)", () => {
  it("passes the scripted stand-in on every check", async () => {
    const report = await run();
    expect(report.checks.map((check) => check.name)).toEqual([...CHANNEL_KIT_CHECKS]);
    expect(report.checks.filter((check) => !check.ok)).toEqual([]);
    expect(report.ok).toBe(true);
  });

  it.each([
    ["a wrong status mapping (429 refused)", "status_mapping", ["status_mapping"]],
    ["a fresh key per retry", "fresh_key", ["one_key_per_message"]],
    ["no signature check", "no_signature", ["inbound_signature", "inbound_stale_or_replayed"]],
    ["an address in a thrown message", "address_thrown", ["no_leak"]],
    ["receipt dedupe on the message id alone", "receipt_by_message", ["receipts_normalised"]],
    ["a delivery id read from an unsigned header", "header_delivery_id", ["delivery_id_signed"]],
    ["a contact's inbound body in a log line", "logs_inbound", ["no_leak"]],
  ] as const)("fails %s by its named check", async (_name, fault, named) => {
    const report = await run(fault);
    expect(report.ok).toBe(false);
    expect(failing(report)).toEqual(named);
    for (const name of named) expect(report.checks.find((check) => check.name === name)?.detail).toBeTruthy();
  });

  it("never names the address, body or a secret in a check's detail", async () => {
    const report = await run("address_thrown");
    const details = JSON.stringify(report.checks);
    expect(details).not.toContain(SECRET);
    expect(details).not.toContain(API_KEY);
    expect(details).not.toMatch(/\+1555\d{7}/);
  });
});
