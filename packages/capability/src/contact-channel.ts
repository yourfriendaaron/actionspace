// SECURITY: the channel-provider port a contact message leaves through and a contact's inbound is verified by, `contracts/security.md` "Security-sensitive paths".
/**
 * The channel-provider port (`CNT-03`, `CNT-06`, `CNT-07`, `CNT-08`,
 * `CONN-20`, `guides/platform-adapters.md` "Channel provider"): one adapter
 * per vendor, taking `fetch`, that sends a rendered contact message over one
 * channel, answers a sent message's status, and verifies then parses the
 * vendor's inbound webhook deliveries.
 *
 * - `send` reads the address only through the `resolveAddress` the
 *   dispatcher passes, inside the call, and never returns, logs or throws it
 *   (`CNT-03a`). The same `idempotency_key` reaches the vendor on every
 *   attempt of one message (`ERR-12`). Only the contact effects adapter
 *   (`contacts.ts`) calls it, behind the dispatch check (`CNT-06`).
 * - `verifyInbound` checks the vendor's HMAC over the raw body and the
 *   configured public URL, and where the vendor signs a timestamp refuses a
 *   delivery outside `INBOUND_TIMESTAMP_TOLERANCE_SECONDS`. Nothing reads the
 *   body for use before it answers `ok` (`CONN-20`).
 * - `parseInbound` takes only a verified delivery and classifies each item as
 *   a message, a receipt or an opt-out keyword. Every delivery id comes from
 *   the signed body, never from an unsigned header (`CNT-08`).
 *
 * `createScriptedChannelProvider` is the stand-in local and test bind
 * (`SEC-20g`): it reaches no network, captures every send, answers what a
 * test scripts, and emits signed inbound messages, receipts and opt-out
 * keywords in a timestamp-signing or a no-timestamp mode.
 */

/** `CNT-01`. The ways to reach a contact, each with at most one recorded address. */
export const CONTACT_CHANNELS = ["sms", "whatsapp", "voice", "email"] as const;

export type ContactChannel = (typeof CONTACT_CHANNELS)[number];

export function isContactChannel(value: unknown): value is ContactChannel {
  return typeof value === "string" && (CONTACT_CHANNELS as readonly string[]).includes(value);
}

/** `CONN-20`. How far a signed timestamp may sit from the receiving clock. */
export const INBOUND_TIMESTAMP_TOLERANCE_SECONDS = 300;

/** What the dispatcher hands a provider: the rendered text, the label already in it (`CNT-10`). */
export interface RenderedContactMessage {
  /** For `voice`, the text spoken by text-to-speech, the label first. */
  readonly text: string;
  /** A vendor template's parameters, for a send through `template_id`. */
  readonly template_params?: Readonly<Record<string, string>>;
}

/** One send: a recorded contact id, never an address (`CNT-03`). */
export interface ChannelSendRequest {
  readonly contact_id: string;
  readonly channel: ContactChannel;
  /** The contact message kind's name, `<domain>.<event>`. */
  readonly kind: string;
  readonly rendered: RenderedContactMessage;
  /** The vendor's template, for a `whatsapp` send outside the vendor's 24-hour window (`CNT-02`). */
  readonly template_id?: string;
}

/**
 * `CNT-03a`. Reads the contact's address on the channel at send time, under
 * the contacts domain's runtime role; `undefined` when none remains. Bound by
 * the dispatcher to the message's own contact and channel.
 */
export type ResolveAddress = (contact_id: string, channel: ContactChannel) => Promise<string | undefined>;

export interface ChannelSendOptions {
  readonly resolveAddress: ResolveAddress;
}

/**
 * What one send came to, in `MessageSendResult`'s shapes (`CNT-06`):
 * `sent` carries the vendor's message id; `refused` is the vendor refusing
 * the content (`400`, `413`, `422`: `reason: "content"`) or anything else
 * that cannot succeed as sent, a missing address among them (`"other"`);
 * `unavailable` is the path (network, `429`, `5xx`), proven not acted on;
 * `timeout` is a result that went unobserved, so the send may have happened;
 * with the vendor's message id, when the vendor gave one first, the drain asks
 * `status` for it before it sends again.
 * A throw is read as `timeout`.
 */
export type ChannelSendResult =
  | { readonly outcome: "sent"; readonly provider_message_id: string }
  | { readonly outcome: "refused"; readonly reason: "content" | "other"; readonly status?: number }
  | { readonly outcome: "unavailable"; readonly status?: number; readonly retry_after_seconds?: number }
  | { readonly outcome: "timeout"; readonly provider_message_id?: string };

/** `CNT-07`. The vendor's answer for a sent message: `pending` awaits a receipt, `unknown` cannot tell. */
export type ChannelDeliveryStatus = "delivered" | "undelivered" | "pending" | "unknown";

/** `CNT-06a`. What a receipt settles. */
export type ChannelReceiptStatus = "delivered" | "undelivered";

/** One webhook request as the route received it: the raw body, before anything parses it. */
export interface InboundRequest {
  /** The configured public URL the vendor posted to, which the HMAC covers. */
  readonly url: string;
  /** Lower-case names. */
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

/** A delivery `verifyInbound` passed: the only input `parseInbound` takes. */
export interface VerifiedInbound {
  readonly verified: true;
  readonly request: InboundRequest;
  readonly verified_at: Date;
}

/** `CONN-20`. Why a delivery was refused: no HMAC, a wrong one, or a signed timestamp out of tolerance. */
export type InboundRefusal = "unsigned" | "tampered" | "stale";

export type InboundVerification =
  | { readonly ok: true; readonly inbound: VerifiedInbound }
  | { readonly ok: false; readonly reason: InboundRefusal };

/**
 * `CNT-08`. One item of a verified delivery. `from` is the sender's address,
 * matched against recorded addresses under the contacts runtime role and
 * never logged; `text` is ingested external text (`SEC-08`).
 */
export type InboundItem =
  | {
      readonly kind: "message";
      readonly delivery_id: string;
      readonly provider_message_id: string;
      readonly channel: ContactChannel;
      readonly from: string;
      readonly text: string;
    }
  | {
      readonly kind: "opt_out";
      readonly delivery_id: string;
      readonly provider_message_id: string;
      readonly channel: ContactChannel;
      readonly from: string;
      readonly text: string;
    }
  | {
      readonly kind: "receipt";
      readonly delivery_id: string;
      readonly provider_message_id: string;
      readonly status: ChannelReceiptStatus;
    };

/** `CNT-08`. A receipt's delivery id: one per (provider message id, status). */
export function receiptDeliveryId(provider_message_id: string, status: ChannelReceiptStatus): string {
  return `${provider_message_id}:${status}`;
}

/** `CNT-03`, `CNT-06`, `CNT-07`, `CNT-08`. One vendor's adapter. */
export interface ChannelProvider {
  /** The provider's name: the effect's `provider` and the webhook's `/webhooks/<name>`. Never text a vendor sent. */
  readonly name: string;
  readonly channels: readonly ContactChannel[];
  send(request: ChannelSendRequest, idempotency_key: string, options: ChannelSendOptions): Promise<ChannelSendResult>;
  /** Throws when the vendor cannot be reached, which the reader takes as `unknown`. */
  status(provider_message_id: string): Promise<ChannelDeliveryStatus>;
  /** Reads nothing of the body for use; `at` is the receiving clock. */
  verifyInbound(request: InboundRequest, at: Date): Promise<InboundVerification>;
  /** Throws on a body the vendor would not send; never on a verified, well-formed one. */
  parseInbound(inbound: VerifiedInbound): Promise<readonly InboundItem[]>;
}

// --- The scripted stand-in ---------------------------------------------------

/** The stand-in's name, so a fixture's route is `/webhooks/scripted-channel`. */
export const SCRIPTED_CHANNEL_PROVIDER = "scripted-channel";

/** The opt-out keywords the stand-in classifies, the locale equivalents included (`CNT-05`). */
export const SCRIPTED_OPT_OUT_KEYWORDS: readonly string[] = Object.freeze([
  "STOP",
  "STOPALL",
  "UNSUBSCRIBE",
  "CANCEL",
  "END",
  "QUIT",
  "BAJA",
  "ARRET",
  "ARRÊT",
  "REZYGNUJ",
  "ABMELDEN",
]);

/** The headers the stand-in's deliveries carry. Only the HMAC and timestamp are signed material's. */
export const SCRIPTED_CHANNEL_HEADERS = Object.freeze({
  hmac: "x-scripted-hmac",
  timestamp: "x-scripted-timestamp",
  /** Unsigned, and never read: a delivery id comes only from the signed body (`CNT-08`). */
  delivery_id: "x-scripted-delivery-id",
});

/** A scripted answer to the next send. */
export type ScriptedChannelSend =
  | "sent"
  /** Content refused, `422`. */
  | "refused"
  /** Refused other than for content, `403`. */
  | "refused_other"
  /** `503` with a `retry_after`. */
  | "unavailable"
  /** The vendor took it under its key, and the answer went unobserved. */
  | "timeout"
  /** The call threw before any answer. */
  | "throw";

/** One send the stand-in took. `address` is what `resolveAddress` answered: the vendor's side alone holds it. */
export interface ScriptedChannelSendRecord {
  readonly request: ChannelSendRequest;
  readonly idempotency_key: string;
  readonly address: string | undefined;
  readonly answer: ScriptedChannelSend;
  readonly result: ChannelSendResult | "threw";
}

/** One item a scripted delivery carries. */
export type ScriptedInboundItem =
  | { readonly type: "message"; readonly from: string; readonly channel: ContactChannel; readonly text: string; readonly provider_message_id?: string }
  | { readonly type: "receipt"; readonly provider_message_id: string; readonly status: ChannelReceiptStatus };

export interface ScriptedChannelOptions {
  /** Default `SCRIPTED_CHANNEL_PROVIDER`. */
  readonly name?: string;
  /** Default every channel. */
  readonly channels?: readonly ContactChannel[];
  /** The HMAC key. */
  readonly secret: string;
  /** `timestamp`: the HMAC covers a timestamp, checked against the tolerance; `no_timestamp`: it does not (Twilio, Meta). */
  readonly mode?: "timestamp" | "no_timestamp";
  /** Default `https://app.example.test/webhooks/<name>`. */
  readonly public_url?: string;
  /** Stamps a delivery's timestamp. */
  readonly now?: () => Date;
}

export interface ScriptedChannelProvider extends ChannelProvider {
  readonly mode: "timestamp" | "no_timestamp";
  readonly public_url: string;
  /** Every send, in order, whatever it was answered. */
  readonly sends: readonly ScriptedChannelSendRecord[];
  /** The sends the vendor accepted: answered `sent`, or `timeout` under a key it now holds. */
  readonly accepted: readonly ScriptedChannelSendRecord[];
  /** Answers the next sends with these, in order; once they run out, every send is `sent`. */
  respond(...answers: ScriptedChannelSend[]): void;
  /** Sets what `status` answers for a message, as the vendor would after delivery. */
  setStatus(provider_message_id: string, status: ChannelDeliveryStatus): void;
  /** Makes `status` throw, as an unreachable vendor does, until called with `false`. */
  statusUnreachable(unreachable?: boolean): void;
  /** A signed delivery of these items, stamped `signed_at` (default `now`). */
  inbound(items: readonly ScriptedInboundItem[], options?: { readonly signed_at?: Date; readonly delivery_id_header?: string }): Promise<InboundRequest>;
  /** A signed inbound message. */
  inboundMessage(message: Omit<Extract<ScriptedInboundItem, { type: "message" }>, "type">, options?: { readonly signed_at?: Date }): Promise<InboundRequest>;
  /** A signed opt-out keyword (default `STOP`). */
  optOut(args: { readonly from: string; readonly channel: ContactChannel; readonly keyword?: string; readonly provider_message_id?: string }): Promise<InboundRequest>;
  /** A signed receipt; a late one is stamped later with `signed_at`. */
  receipt(provider_message_id: string, status: ChannelReceiptStatus, options?: { readonly signed_at?: Date }): Promise<InboundRequest>;
  /** The same delivery with its body changed after it was signed. */
  tamper(request: InboundRequest): InboundRequest;
}

const encoder = new TextEncoder();

async function hmacKey(secret: string): Promise<CryptoKey> {
  return globalThis.crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

function hex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function fromHex(text: string): Uint8Array<ArrayBuffer> | undefined {
  if (!/^(?:[0-9a-f]{2})+$/.test(text)) return undefined;
  const out = new Uint8Array(text.length / 2);
  for (let at = 0; at < out.length; at += 1) out[at] = Number.parseInt(text.slice(at * 2, at * 2 + 2), 16);
  return out;
}

/** What the HMAC covers: the timestamp where one is signed, the public URL, and the raw body. */
function signedMaterial(url: string, body: string, timestamp: string | undefined): Uint8Array<ArrayBuffer> {
  return encoder.encode(`${timestamp === undefined ? "" : `${timestamp}.`}${url}\n${body}`);
}

function isOptOut(text: string): boolean {
  const word = text.trim().toUpperCase();
  return SCRIPTED_OPT_OUT_KEYWORDS.includes(word);
}

/**
 * The scripted channel provider (`SEC-20g`): no network, every send kept in
 * memory, and inbound deliveries signed with the configured secret. A retry
 * under a key the vendor already took answers that message's id again, as a
 * vendor's idempotency does.
 */
export function createScriptedChannelProvider(options: ScriptedChannelOptions): ScriptedChannelProvider {
  const name = options.name ?? SCRIPTED_CHANNEL_PROVIDER;
  const channels = Object.freeze([...(options.channels ?? CONTACT_CHANNELS)]);
  const mode = options.mode ?? "timestamp";
  const public_url = options.public_url ?? `https://app.example.test/webhooks/${name}`;
  const now = options.now ?? (() => new Date());
  if (typeof options.secret !== "string" || options.secret.length < 16) {
    throw new Error("createScriptedChannelProvider: secret is at least 16 characters.");
  }
  const key = hmacKey(options.secret);
  const sends: ScriptedChannelSendRecord[] = [];
  const script: ScriptedChannelSend[] = [];
  /** The vendor's own record: the message id each key was accepted under, and each message's status. */
  const byKey = new Map<string, string>();
  const statuses = new Map<string, ChannelDeliveryStatus>();
  let unreachable = false;
  let messages = 0;
  let inboundIds = 0;

  const accept = (idempotency_key: string): string => {
    const known = byKey.get(idempotency_key);
    if (known !== undefined) return known;
    messages += 1;
    const id = `scm_${String(messages).padStart(6, "0")}`;
    byKey.set(idempotency_key, id);
    statuses.set(id, "pending");
    return id;
  };

  const sign = async (body: string, signed_at: Date): Promise<Record<string, string>> => {
    const timestamp = mode === "timestamp" ? String(Math.floor(signed_at.getTime() / 1000)) : undefined;
    const mac = await globalThis.crypto.subtle.sign("HMAC", await key, signedMaterial(public_url, body, timestamp));
    return {
      "content-type": "application/json",
      [SCRIPTED_CHANNEL_HEADERS.hmac]: hex(mac),
      ...(timestamp === undefined ? {} : { [SCRIPTED_CHANNEL_HEADERS.timestamp]: timestamp }),
    };
  };

  const provider: ScriptedChannelProvider = {
    name,
    channels,
    mode,
    public_url,
    sends,
    get accepted() {
      return sends.filter((send) => send.answer === "sent" || send.answer === "timeout");
    },
    respond(...answers) {
      script.push(...answers);
    },
    setStatus(provider_message_id, status) {
      statuses.set(provider_message_id, status);
    },
    statusUnreachable(value = true) {
      unreachable = value;
    },

    async send(request, idempotency_key, sendOptions) {
      const answer = script.shift() ?? "sent";
      const address = await sendOptions.resolveAddress(request.contact_id, request.channel);
      const record = (result: ChannelSendResult | "threw"): void => {
        sends.push({ request: structuredClone(request), idempotency_key, address, answer, result });
      };
      if (answer === "throw") {
        record("threw");
        throw new Error(`${name}: scripted failure`);
      }
      let result: ChannelSendResult;
      if (address === undefined || !channels.includes(request.channel)) {
        result = { outcome: "refused", reason: "other", status: 422 };
      } else if (answer === "refused") {
        result = { outcome: "refused", reason: "content", status: 422 };
      } else if (answer === "refused_other") {
        result = { outcome: "refused", reason: "other", status: 403 };
      } else if (answer === "unavailable") {
        result = { outcome: "unavailable", status: 503, retry_after_seconds: 30 };
      } else if (answer === "timeout") {
        accept(idempotency_key);
        result = { outcome: "timeout" };
      } else {
        result = { outcome: "sent", provider_message_id: accept(idempotency_key) };
      }
      record(result);
      return result;
    },

    async status(provider_message_id) {
      if (unreachable) throw new Error(`${name}: status unreachable`);
      return statuses.get(provider_message_id) ?? "unknown";
    },

    async verifyInbound(request, at) {
      const mac = fromHex(request.headers[SCRIPTED_CHANNEL_HEADERS.hmac] ?? "");
      if (mac === undefined) return { ok: false, reason: "unsigned" };
      const timestamp = request.headers[SCRIPTED_CHANNEL_HEADERS.timestamp];
      if (mode === "timestamp" && (timestamp === undefined || !/^\d{1,12}$/.test(timestamp))) return { ok: false, reason: "unsigned" };
      const signed = await globalThis.crypto.subtle.verify(
        "HMAC",
        await key,
        mac,
        signedMaterial(request.url, request.body, mode === "timestamp" ? timestamp : undefined),
      );
      // The URL is the configured one: a delivery signed for another endpoint is not this one's.
      if (!signed || request.url !== public_url) return { ok: false, reason: "tampered" };
      if (mode === "timestamp" && Math.abs(at.getTime() / 1000 - Number(timestamp)) > INBOUND_TIMESTAMP_TOLERANCE_SECONDS) {
        return { ok: false, reason: "stale" };
      }
      return { ok: true, inbound: Object.freeze({ verified: true, request, verified_at: at }) };
    },

    async parseInbound(inbound) {
      if (inbound?.verified !== true) throw new Error(`${name}: parseInbound takes only a verified delivery (CONN-20).`);
      const parsed: unknown = JSON.parse(inbound.request.body);
      const items = (parsed as { items?: unknown })?.items;
      if (!Array.isArray(items)) throw new Error(`${name}: a delivery carries an items array.`);
      return items.map((raw: unknown): InboundItem => {
        const item = raw as Record<string, unknown>;
        const id = item["id"];
        if (typeof id !== "string" || id === "") throw new Error(`${name}: an item carries its message id.`);
        if (item["type"] === "receipt") {
          const status = item["status"];
          if (status !== "delivered" && status !== "undelivered") throw new Error(`${name}: a receipt's status is delivered or undelivered.`);
          return { kind: "receipt", delivery_id: receiptDeliveryId(id, status), provider_message_id: id, status };
        }
        const channel = item["channel"];
        const from = item["from"];
        const text = item["text"];
        if (item["type"] !== "message" || !isContactChannel(channel) || typeof from !== "string" || typeof text !== "string") {
          throw new Error(`${name}: an item is a message or a receipt.`);
        }
        return { kind: isOptOut(text) ? "opt_out" : "message", delivery_id: id, provider_message_id: id, channel, from, text };
      });
    },

    async inbound(items, inboundOptions = {}) {
      const body = JSON.stringify({
        items: items.map((item) => {
          if (item.type === "receipt") return { type: "receipt", id: item.provider_message_id, status: item.status };
          inboundIds += 1;
          return {
            type: "message",
            id: item.provider_message_id ?? `sci_${String(inboundIds).padStart(6, "0")}`,
            channel: item.channel,
            from: item.from,
            text: item.text,
          };
        }),
      });
      const headers = await sign(body, inboundOptions.signed_at ?? now());
      return {
        url: public_url,
        headers: {
          ...headers,
          ...(inboundOptions.delivery_id_header === undefined ? {} : { [SCRIPTED_CHANNEL_HEADERS.delivery_id]: inboundOptions.delivery_id_header }),
        },
        body,
      };
    },

    inboundMessage(message, inboundOptions = {}) {
      return provider.inbound([{ type: "message", ...message }], inboundOptions);
    },

    optOut(args) {
      return provider.inbound([
        {
          type: "message",
          from: args.from,
          channel: args.channel,
          text: args.keyword ?? "STOP",
          ...(args.provider_message_id === undefined ? {} : { provider_message_id: args.provider_message_id }),
        },
      ]);
    },

    receipt(provider_message_id, status, inboundOptions = {}) {
      return provider.inbound([{ type: "receipt", provider_message_id, status }], inboundOptions);
    },

    tamper(request) {
      return { ...request, headers: { ...request.headers }, body: request.body.replace(/"text":"/, '"text":"tampered ') + (request.body.includes('"text":"') ? "" : " ") };
    },
  };
  return provider;
}
