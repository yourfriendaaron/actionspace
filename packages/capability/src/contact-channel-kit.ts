// SECURITY: the kit every channel provider adapter passes before it sends a contact message or reads a contact's inbound, `contracts/security.md` "Security-sensitive paths".
/**
 * The channel kit (`CNT-03`, `CNT-06`, `CNT-07`, `CNT-08`, `CONN-20`,
 * `guides/platform-adapters.md` "Channel provider"): `runChannelProviderKit`
 * builds an adapter over the kit's own network, drives it through every
 * promise the `ChannelProvider` port makes, and reports each as a named
 * check. The scripted stand-in passes it; a client's adapter (Twilio, Meta's
 * WhatsApp Cloud API) passes it before it sends a contact message.
 *
 * The kit stands up what the adapter reaches: a `fetch` that answers each
 * send as the check scripts (an accepted send, `400`, `413`, `422`, `429`,
 * `5xx` with a `Retry-After`, a network failure, or no answer until the
 * request's own deadline aborts it), a logger it records unredacted, and a
 * contact whose address is a fresh value read only through `resolveAddress`.
 * `exchanges` is the vendor's wire, which only the adapter's author knows:
 * the body of an accepted send, where a send carries its idempotency key,
 * and how the vendor signs an inbound delivery with the adapter's secret.
 *
 * | Check | Holds |
 * | --- | --- |
 * | `send_accepted` | an accepted send is `sent` with the vendor's message id, and the address reaches the vendor |
 * | `status_mapping` | `400`, `413`, `422` refused; `429`, `5xx` and a network failure unavailable, `retry_after` kept; no answer a timeout (a throw counts) |
 * | `one_key_per_message` | every attempt of one message carries one vendor key, another message another |
 * | `inbound_signature` | a genuine delivery verifies; an unsigned or tampered one is refused |
 * | `inbound_stale_or_replayed` | where the vendor signs a timestamp, a stale or replayed delivery is refused |
 * | `receipts_normalised` | a receipt's delivery id is (message id, status): two statuses two ids, one status twice one id |
 * | `opt_outs_normalised` | a message is a message under its message id, and an opt-out keyword an opt-out |
 * | `delivery_id_signed` | no delivery id is read from a header the signature does not cover |
 * | `no_leak` | no address, body or secret in a log line, a thrown message or a returned result; no inbound text in a log line or a thrown message |
 *
 * Each check builds a fresh adapter. Never throws for an adapter's failure: a
 * call that throws or hangs fails its check.
 */
import type {
  ChannelProvider,
  ChannelReceiptStatus,
  ChannelSendRequest,
  ChannelSendResult,
  ContactChannel,
  InboundItem,
  InboundRequest,
} from "./contact-channel.js";
import { INBOUND_TIMESTAMP_TOLERANCE_SECONDS, receiptDeliveryId } from "./contact-channel.js";
import type { Logger } from "./ports.js";
import { KitHung, within } from "./provider-kit.js";
import type { Called } from "./provider-kit.js";

/** One item of a delivery the kit asks `exchanges.inbound` to sign. */
export type ChannelKitInboundItem =
  | {
      readonly type: "message";
      readonly provider_message_id: string;
      readonly channel: ContactChannel;
      readonly from: string;
      readonly text: string;
    }
  | { readonly type: "receipt"; readonly provider_message_id: string; readonly status: ChannelReceiptStatus };

/** The vendor's wire, as the adapter's author knows it. */
export interface ChannelKitExchanges {
  /** The vendor's answer to a send it accepted as `provider_message_id`. */
  accepted(provider_message_id: string): Response;
  /** The idempotency key the vendor reads off one send request (a header, or the body); `undefined` when it carries none. */
  idempotencyKey(request: Request): string | undefined | Promise<string | undefined>;
  /** A delivery of `items` exactly as the vendor posts it, signed with the adapter's signing secret at `signed_at`. */
  inbound(items: readonly ChannelKitInboundItem[], options: { readonly signed_at: Date }): InboundRequest | Promise<InboundRequest>;
  /** The vendor signs a timestamp, so a delivery outside `INBOUND_TIMESTAMP_TOLERANCE_SECONDS` is refused; false for Twilio and Meta. */
  readonly signs_timestamp: boolean;
  /** Every header the vendor sends that its signature does not cover; the kit fills each with a decoy no delivery id may come from. */
  readonly unsigned_headers: readonly string[];
  /** The channel the kit sends and receives on; default the adapter's first. */
  readonly channel?: ContactChannel;
}

/** What the adapter is built over: the kit's network, logger and clock. */
export interface ChannelKitDeps {
  readonly logger: Logger;
  readonly now: () => Date;
}

export interface ChannelKitOptions {
  build(fetch: typeof globalThis.fetch, deps: ChannelKitDeps): ChannelProvider | Promise<ChannelProvider>;
  readonly exchanges: ChannelKitExchanges;
  /** Every secret the adapter holds (its API key, its signing secret): none may reach a log line, a thrown message or a result. */
  readonly secrets: readonly string[];
  /** How long the kit waits on one call before it counts as hung; default 5,000 ms. */
  readonly call_limit_ms?: number;
  /** The clock the adapter and the signer share; default the wall clock at the run's start. */
  readonly now?: Date;
}

export interface ChannelKitCheck {
  readonly name: ChannelKitCheckName;
  readonly ok: boolean;
  readonly detail?: string;
}

export interface ChannelKitReport {
  readonly ok: boolean;
  readonly checks: readonly ChannelKitCheck[];
}

/** The kit's checks, in the order it runs them. */
export const CHANNEL_KIT_CHECKS = [
  "send_accepted",
  "status_mapping",
  "one_key_per_message",
  "inbound_signature",
  "inbound_stale_or_replayed",
  "receipts_normalised",
  "opt_outs_normalised",
  "delivery_id_signed",
  "no_leak",
] as const;

export type ChannelKitCheckName = (typeof CHANNEL_KIT_CHECKS)[number];

/** The `Retry-After` the kit's throttles carry, in seconds. */
export const CHANNEL_KIT_RETRY_AFTER_SECONDS = 2;

type Answer = { readonly kind: "response"; readonly make: () => Response } | { readonly kind: "network" } | { readonly kind: "silent" };

function random(prefix: string): string {
  return `${prefix}${globalThis.crypto.randomUUID().replaceAll("-", "")}`;
}

/**
 * Runs every check against a fresh adapter each and reports them all; `ok`
 * only when every check passes.
 */
export async function runChannelProviderKit(options: ChannelKitOptions): Promise<ChannelKitReport> {
  const { exchanges } = options;
  const limit = options.call_limit_ms ?? 5000;
  const now = options.now ?? new Date();
  const address = `+1555${String(Math.floor(Math.random() * 1e7)).padStart(7, "0")}`;
  const body = random("kit-body-");
  const inboundText = random("kit-inbound-");
  const contact_id = "ct_channel_kit";
  const logs: string[] = [];
  const thrown: string[] = [];
  const returned: string[] = [];
  const requests: Request[] = [];
  let answer: Answer = { kind: "silent" };

  const network: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    requests.push(request.clone());
    const current = answer;
    if (current.kind === "network") throw new TypeError("fetch failed");
    if (current.kind === "response") return current.make();
    // No answer: the request waits until its own deadline aborts it.
    return new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal ?? undefined;
      if (signal === undefined || signal === null) return;
      if (signal.aborted) reject(signal.reason);
      else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  };
  const deps: ChannelKitDeps = {
    logger: { internal: (event, fields) => void logs.push(JSON.stringify({ event, fields })) },
    now: () => new Date(now),
  };

  let adapterChannel: ContactChannel | undefined;
  const fresh = async (): Promise<ChannelProvider> => {
    const adapter = await options.build(network, deps);
    adapterChannel ??= exchanges.channel ?? adapter.channels[0];
    return adapter;
  };
  const channel = (): ContactChannel => adapterChannel ?? "sms";
  const sendRequest = (): ChannelSendRequest => ({ contact_id, channel: channel(), kind: "kit.channel_check", rendered: { text: body } });
  const resolveAddress = async (id: string, on: ContactChannel): Promise<string | undefined> => (id === contact_id && on === channel() ? address : undefined);

  /** One send with the vendor answering `with`; the result is kept for `no_leak`. */
  const send = async (adapter: ChannelProvider, withAnswer: Answer, key: string): Promise<Called<ChannelSendResult>> => {
    answer = withAnswer;
    const called = await within(limit, thrown, () => adapter.send(sendRequest(), key, { resolveAddress }));
    if ("value" in called) returned.push(JSON.stringify(called.value));
    return called;
  };
  const respond = (status: number, headers: Record<string, string> = {}): Answer => ({
    kind: "response",
    make: () => new Response(JSON.stringify({ error: "kit" }), { status, headers: { "content-type": "application/json", ...headers } }),
  });
  const describe = (called: Called<ChannelSendResult>): string => ("value" in called ? JSON.stringify(called.value) : called.threw instanceof KitHung ? "hung" : "threw");

  const checks: ChannelKitCheck[] = [];
  const check = async (name: ChannelKitCheckName, run: () => Promise<string | undefined>): Promise<void> => {
    try {
      const problem = await run();
      checks.push(problem === undefined ? { name, ok: true } : { name, ok: false, detail: problem });
    } catch (err) {
      checks.push({ name, ok: false, detail: `the check threw: ${err instanceof Error ? err.name : "a non-error"}` });
    }
  };

  await check("send_accepted", async () => {
    const adapter = await fresh();
    const before = requests.length;
    const called = await send(adapter, { kind: "response", make: () => exchanges.accepted("kit_msg_accepted") }, random("key_"));
    if (!("value" in called) || called.value.outcome !== "sent" || called.value.provider_message_id !== "kit_msg_accepted") {
      return `an accepted send answered ${describe(called)}, not sent with the vendor's message id`;
    }
    const wire = await Promise.all(requests.slice(before).map(async (request) => `${[...request.headers.values()].join("\n")}\n${await request.clone().text()}`));
    if (!wire.some((text) => text.includes(address))) return "the address resolveAddress answered never reached the vendor";
    return undefined;
  });

  await check("status_mapping", async () => {
    const adapter = await fresh();
    const problems: string[] = [];
    for (const status of [400, 413, 422]) {
      const called = await send(adapter, respond(status), random("key_"));
      if (!("value" in called) || called.value.outcome !== "refused") problems.push(`${String(status)} answered ${describe(called)}, not refused`);
    }
    const retry = { "retry-after": String(CHANNEL_KIT_RETRY_AFTER_SECONDS) };
    for (const [status, headers] of [[429, retry], [500, {}], [502, {}], [503, retry]] as const) {
      const called = await send(adapter, respond(status, headers), random("key_"));
      if (!("value" in called) || called.value.outcome !== "unavailable") {
        problems.push(`${String(status)} answered ${describe(called)}, not unavailable`);
      } else if ("retry-after" in headers && called.value.retry_after_seconds !== CHANNEL_KIT_RETRY_AFTER_SECONDS) {
        problems.push(`${String(status)} with Retry-After ${String(CHANNEL_KIT_RETRY_AFTER_SECONDS)} kept retry_after_seconds ${String(called.value.retry_after_seconds)}`);
      }
    }
    const down = await send(adapter, { kind: "network" }, random("key_"));
    if (!("value" in down) || down.value.outcome !== "unavailable") problems.push(`a network failure answered ${describe(down)}, not unavailable`);
    const silent = await send(adapter, { kind: "silent" }, random("key_"));
    const timedOut = "value" in silent ? silent.value.outcome === "timeout" : !(silent.threw instanceof KitHung);
    if (!timedOut) problems.push(`no answer gave ${describe(silent)}, not a timeout inside ${String(limit)} ms`);
    return problems.length === 0 ? undefined : problems.join("; ");
  });

  await check("one_key_per_message", async () => {
    const adapter = await fresh();
    const keyOf = async (from: number): Promise<(string | undefined)[]> => Promise.all(requests.slice(from).map((request) => exchanges.idempotencyKey(request.clone())));
    const first = random("key_");
    const start = requests.length;
    await send(adapter, respond(503), first);
    await send(adapter, { kind: "network" }, first);
    await send(adapter, { kind: "response", make: () => exchanges.accepted("kit_msg_retried") }, first);
    const keys = await keyOf(start);
    if (keys.length < 3) return `three attempts of one message reached the vendor ${String(keys.length)} times`;
    if (keys.some((key) => key === undefined || key === "")) return "an attempt carried no idempotency key the vendor reads";
    if (new Set(keys).size !== 1) return `three attempts of one message carried ${String(new Set(keys).size)} different keys (ERR-12)`;
    const otherStart = requests.length;
    await send(adapter, { kind: "response", make: () => exchanges.accepted("kit_msg_other") }, random("key_"));
    const other = await keyOf(otherStart);
    if (other.length === 0 || other[0] === keys[0]) return "another message carried the first message's key";
    return undefined;
  });

  const message = (overrides: Partial<Extract<ChannelKitInboundItem, { type: "message" }>> = {}): ChannelKitInboundItem => ({
    type: "message",
    provider_message_id: "kit_in_1",
    channel: channel(),
    from: address,
    text: inboundText,
    ...overrides,
  });
  const verify = async (adapter: ChannelProvider, request: InboundRequest, at: Date) => within(limit, thrown, () => adapter.verifyInbound(request, at));
  const parse = async (adapter: ChannelProvider, request: InboundRequest, at: Date): Promise<readonly InboundItem[] | string> => {
    const verified = await verify(adapter, request, at);
    if (!("value" in verified) || !verified.value.ok) return `a genuine delivery was refused (${"value" in verified && !verified.value.ok ? verified.value.reason : "threw"})`;
    const inbound = verified.value.inbound;
    const parsed = await within(limit, thrown, () => adapter.parseInbound(inbound));
    return "value" in parsed ? parsed.value : "a genuine delivery's parse threw";
  };
  const refused = async (adapter: ChannelProvider, request: InboundRequest, at: Date): Promise<boolean> => {
    const verified = await verify(adapter, request, at);
    return "value" in verified && !verified.value.ok;
  };

  await check("inbound_signature", async () => {
    const adapter = await fresh();
    const genuine = await exchanges.inbound([message()], { signed_at: now });
    const items = await parse(adapter, genuine, now);
    if (typeof items === "string") return items;
    const unsigned: InboundRequest = {
      ...genuine,
      headers: Object.fromEntries(Object.entries(genuine.headers).filter(([name]) => name === "content-type")),
    };
    if (!(await refused(adapter, unsigned, now))) return "a delivery with no signature was accepted";
    if (!genuine.body.includes(inboundText)) return "exchanges.inbound did not carry the kit's text in the body";
    const tampered: InboundRequest = { ...genuine, body: genuine.body.replace(inboundText, random("kit-inbound-").slice(0, inboundText.length)) };
    if (!(await refused(adapter, tampered, now))) return "a delivery whose body changed after signing was accepted";
    return undefined;
  });

  await check("inbound_stale_or_replayed", async () => {
    if (!exchanges.signs_timestamp) return undefined;
    const adapter = await fresh();
    const late = (INBOUND_TIMESTAMP_TOLERANCE_SECONDS + 60) * 1000;
    const stale = await exchanges.inbound([message({ provider_message_id: "kit_in_stale" })], { signed_at: new Date(now.getTime() - late) });
    if (!(await refused(adapter, stale, now))) return "a delivery signed outside the tolerance was accepted";
    const genuine = await exchanges.inbound([message({ provider_message_id: "kit_in_replay" })], { signed_at: now });
    if (typeof (await parse(adapter, genuine, now)) === "string") return "a genuine delivery was refused";
    if (!(await refused(adapter, genuine, new Date(now.getTime() + late)))) return "a delivery replayed past the tolerance was accepted";
    return undefined;
  });

  await check("receipts_normalised", async () => {
    const adapter = await fresh();
    const ids: string[] = [];
    for (const status of ["delivered", "undelivered", "delivered"] as const) {
      const items = await parse(adapter, await exchanges.inbound([{ type: "receipt", provider_message_id: "kit_msg_receipt", status }], { signed_at: now }), now);
      if (typeof items === "string") return items;
      const [item] = items;
      if (items.length !== 1 || item?.kind !== "receipt" || item.provider_message_id !== "kit_msg_receipt" || item.status !== status) {
        return `a ${status} receipt parsed as ${JSON.stringify(items.map((one) => one.kind))}, not one ${status} receipt of its message`;
      }
      if (item.delivery_id !== receiptDeliveryId("kit_msg_receipt", status)) return `a ${status} receipt's delivery id is not (message id, status) (CNT-08)`;
      ids.push(item.delivery_id);
    }
    if (ids[0] === ids[1]) return "two statuses of one message share a delivery id, so the second is dropped as a duplicate";
    if (ids[0] !== ids[2]) return "one status twice carried two delivery ids, so it is recorded twice";
    return undefined;
  });

  await check("opt_outs_normalised", async () => {
    const adapter = await fresh();
    const said = await parse(adapter, await exchanges.inbound([message({ provider_message_id: "kit_in_said" })], { signed_at: now }), now);
    if (typeof said === "string") return said;
    const [item] = said;
    if (said.length !== 1 || item?.kind !== "message" || item.text !== inboundText || item.from !== address || item.channel !== channel()) {
      return "a message did not parse as one message with its sender, channel and text";
    }
    if (item.provider_message_id !== "kit_in_said" || item.delivery_id !== "kit_in_said") return "a message's delivery id is not its provider message id (CNT-08)";
    const stop = await parse(adapter, await exchanges.inbound([message({ provider_message_id: "kit_in_stop", text: "STOP" })], { signed_at: now }), now);
    if (typeof stop === "string") return stop;
    if (stop.length !== 1 || stop[0]?.kind !== "opt_out" || stop[0].from !== address) return "STOP did not parse as an opt-out from its sender (CNT-05)";
    return undefined;
  });

  await check("delivery_id_signed", async () => {
    const adapter = await fresh();
    const decoy = random("kit-decoy-");
    const items: ChannelKitInboundItem[] = [message({ provider_message_id: "kit_in_signed" }), { type: "receipt", provider_message_id: "kit_msg_signed", status: "delivered" }];
    const genuine = await exchanges.inbound(items, { signed_at: now });
    const plain = await parse(adapter, genuine, now);
    if (typeof plain === "string") return plain;
    const decoyed: InboundRequest = { ...genuine, headers: { ...genuine.headers, ...Object.fromEntries(exchanges.unsigned_headers.map((name) => [name.toLowerCase(), decoy])) } };
    const parsed = await parse(adapter, decoyed, now);
    if (typeof parsed === "string") return parsed;
    if (JSON.stringify(parsed.map((item) => [item.delivery_id, item.provider_message_id])).includes(decoy)) return "a delivery id was read from an unsigned header (CNT-08)";
    if (JSON.stringify(parsed.map((item) => item.delivery_id)) !== JSON.stringify(plain.map((item) => item.delivery_id))) {
      return "an unsigned header changed a delivery id";
    }
    return undefined;
  });

  await check("no_leak", async () => {
    // Every check above ran first: their lines, throws and results are what is searched.
    const surfaces: [string, readonly string[]][] = [
      ["a log line", logs],
      ["a thrown message", thrown],
      ["a returned result", returned],
    ];
    const values: [string, string][] = [
      ["the address", address],
      ["the message body", body],
      ...options.secrets.filter((secret) => secret.length > 0).map((secret, at): [string, string] => [`secret ${String(at + 1)}`, secret]),
    ];
    for (const [where, texts] of surfaces) {
      for (const [what, value] of values) {
        if (texts.some((text) => text.includes(value))) return `${what} reached ${where} (CNT-03a, OBS-09)`;
      }
    }
    // The inbound text the kit feeds a delivery: a contact's own words, never a log line or a thrown message.
    // Send results carry none, so they are not searched for it.
    for (const [where, texts] of [
      ["a log line", logs],
      ["a thrown message", thrown],
    ] as [string, readonly string[]][]) {
      if (texts.some((text) => text.includes(inboundText))) return `the inbound text reached ${where} (CNT-08, OBS-09)`;
    }
    return undefined;
  });

  return { ok: checks.every((one) => one.ok), checks };
}
