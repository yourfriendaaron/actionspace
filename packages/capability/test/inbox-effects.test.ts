/**
 * The `kernel.inbox` effects provider and the kernel inbox client (as-fsy.6,
 * CONTRACT-NOTES 8): a staging capability dispatches `kernel.inbox` with the
 * staged act's id; after commit the provider loads the act's post from the
 * app's record and posts it; other providers keep the app's own port. The
 * client posts under the service token, maps an unreachable kernel to
 * `KernelUnreachable` and a refusal to `InboxPostRefused`.
 */
import { describe, expect, it } from "vitest";
import {
  InboxPostRefused,
  KERNEL_INBOX_PROVIDER,
  KernelUnreachable,
  Registry,
  StagedActNotFound,
  createInvoker,
  createKernelInboxClient,
  createMemoryInboxPort,
  withInboxEffects,
} from "../src/index.js";
import type { InboxItemPost, InvocationContext } from "../src/index.js";
import { captureLogger } from "../src/testing.js";
import { createMemoryEffects } from "../src/memory-ports.js";
import { descriptor, meta, testContext, testPorts } from "./helpers.js";

/** The app's own functions, from the in-memory effects port. */
function appEffects(port: ReturnType<typeof createMemoryEffects>) {
  return { stage: port.stage, record: port.record, sendOther: port.send };
}

const STAGED: InboxItemPost = {
  kind: "staged_act",
  app: "grants",
  ref_id: "act_01",
  payload_hash: "a".repeat(64),
  rendered: "Hold purchase request 12 for review.",
  recipient_sub: "usr_manager",
  deadline: new Date("2026-11-03T12:00:00.000Z"),
  agent_sub: "agt_watcher",
  requester_sub: "usr_officer",
  capability: "hold_purchase_request",
  correlation_id: "from-the-record",
};

describe("the kernel.inbox effects provider", () => {
  it("posts the staged act's record after commit, under the invocation's correlation id", async () => {
    const inbox = createMemoryInboxPort();
    const app = createMemoryEffects();
    const effects = withInboxEffects(appEffects(app), {
      inbox,
      load: async ({ target }) => (target === STAGED.ref_id ? STAGED : undefined),
    });
    const { ports } = testPorts({ effects });
    const cap = new Registry().define(
      descriptor({
        handler: async (_input: unknown, ctx: InvocationContext) => {
          await ctx.dispatch({ provider: KERNEL_INBOX_PROVIDER, target: "act_01", idempotency_key: "act_01" });
          return { firm: { id: "frm_01", name: "Northwind" } };
        },
      }),
    );
    await createInvoker(ports)(cap, { name: "N" }, testContext(), meta);
    expect(inbox.items).toHaveLength(1);
    expect(inbox.items[0]?.ref_id).toBe("act_01");
    expect(inbox.items[0]?.correlation_id).not.toBe("from-the-record");
    expect(app.sent).toHaveLength(0);
    expect(app.outcomes.map((one) => one.outcome)).toEqual(["sent"]);
    expect(app.outcomes[0]?.result).toEqual({ inbox_item_id: inbox.items[0]?.inbox_item_id });
  });

  it("sends every other provider through the app's own port", async () => {
    const inbox = createMemoryInboxPort();
    const app = createMemoryEffects();
    const effects = withInboxEffects(appEffects(app), { inbox, load: async () => STAGED });
    await effects.send({ provider: "stripe", target: "pi_1", idempotency_key: "k" }, { correlation_id: "c", reportSpend: () => undefined });
    expect(app.sent).toHaveLength(1);
    expect(inbox.calls).toBe(0);
  });

  it("refuses a staged act the app does not hold, or a record naming another act", async () => {
    const inbox = createMemoryInboxPort();
    const ctx = { correlation_id: "c", reportSpend: () => undefined };
    const missing = withInboxEffects(appEffects(createMemoryEffects()), { inbox, load: async () => undefined });
    await expect(missing.send({ provider: KERNEL_INBOX_PROVIDER, target: "act_01", idempotency_key: "k" }, ctx)).rejects.toBeInstanceOf(StagedActNotFound);
    const other = withInboxEffects(appEffects(createMemoryEffects()), { inbox, load: async () => STAGED });
    await expect(other.send({ provider: KERNEL_INBOX_PROVIDER, target: "act_02", idempotency_key: "k" }, ctx)).rejects.toBeInstanceOf(StagedActNotFound);
    expect(inbox.calls).toBe(0);
  });

  it("is idempotent on (app, kind, ref_id) in the memory stub, and fails closed when unreachable", async () => {
    const inbox = createMemoryInboxPort();
    const first = await inbox.post(STAGED);
    expect(await inbox.post(STAGED)).toEqual(first);
    expect(inbox.items).toHaveLength(1);
    inbox.unreachable = true;
    await expect(inbox.post(STAGED)).rejects.toBeInstanceOf(KernelUnreachable);
  });
});

describe("the kernel inbox client", () => {
  function client(answer: () => Promise<Response> | Response, seen: Request[] = []) {
    return createKernelInboxClient({
      endpoint: "https://kernel.fixture.test/v1/inbox/items",
      serviceToken: async () => "service-token",
      logger: captureLogger(),
      timeoutMs: 500,
      fetch: async (input, init) => {
        seen.push(new Request(input, init));
        return answer();
      },
    });
  }

  it("posts the item with the service token and returns the kernel's id", async () => {
    const seen: Request[] = [];
    const posted = await client(() => Response.json({ inbox_item_id: "ibx_1" }, { status: 201 }), seen).post(STAGED);
    expect(posted).toEqual({ inbox_item_id: "ibx_1" });
    expect(seen[0]?.headers.get("authorization")).toBe("Bearer service-token");
    const body = (await seen[0]?.json()) as Record<string, unknown>;
    expect(body["deadline"]).toBe("2026-11-03T12:00:00.000Z");
    expect(body["ref_id"]).toBe("act_01");
  });

  it("maps a 429, a 5xx, a network failure and a failing service token to KernelUnreachable", async () => {
    await expect(client(() => new Response("", { status: 429 })).post(STAGED)).rejects.toBeInstanceOf(KernelUnreachable);
    await expect(client(() => new Response("", { status: 503 })).post(STAGED)).rejects.toBeInstanceOf(KernelUnreachable);
    await expect(
      client(() => {
        throw new TypeError("fetch failed");
      }).post(STAGED),
    ).rejects.toBeInstanceOf(KernelUnreachable);
    await expect(
      createKernelInboxClient({
        endpoint: "https://kernel.fixture.test/v1/inbox/items",
        serviceToken: async () => {
          throw new Error("token service down");
        },
        logger: captureLogger(),
        timeoutMs: 500,
      }).post(STAGED),
    ).rejects.toBeInstanceOf(KernelUnreachable);
  });

  it("maps a refusal to InboxPostRefused with the kernel's code and nothing else", async () => {
    const refused = await client(() =>
      Response.json({ code: "forbidden", detail: "secret detail" }, { status: 403 }),
    )
      .post(STAGED)
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(InboxPostRefused);
    expect((refused as InboxPostRefused).code).toBe("forbidden");
    expect((refused as Error).message).not.toContain("secret detail");
  });
});
