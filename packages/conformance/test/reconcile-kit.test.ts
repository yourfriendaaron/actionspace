/**
 * The reconcile kit (`CONN-19`, `CONN-23`) on the scripted deposit-repository
 * vendor stand-in, given a target its vendor no longer holds: the stand-in
 * passes, and providers that ignore the key, answer outside the closed set,
 * implement no reconcile, or answer a vendor not-found other than as `Gone`,
 * fail.
 */
import { describe, expect, it } from "vitest";
import { SCRIPTED_DEPOSIT_GONE_TARGET, createScriptedDepositRepository } from "../../agent-runtime/src/testing.js";
import { Gone, Indeterminate, InternalError } from "../../capability/src/errors.js";
import { runReconcileKit } from "../src/index.js";
import type { ReconcileKitProvider } from "../src/index.js";

const GONE_TARGET = "repo_7f3c";
const options = { goneTarget: GONE_TARGET };

/** The stand-in, whose vendor answers not-found for `GONE_TARGET` with `notFound`. */
function vendor(notFound: (key: string) => unknown = () => new Gone(`The repository ${GONE_TARGET} no longer exists.`)): ReconcileKitProvider {
  const repository = createScriptedDepositRepository();
  return {
    provider: repository.provider,
    send: async (effect, ctx) => {
      if (effect.target === GONE_TARGET) {
        const answer = notFound(effect.idempotency_key);
        if (answer instanceof Error) throw answer;
        return answer;
      }
      return repository.send(effect, ctx);
    },
    reconcile: (key) => repository.reconcile(key),
  };
}

describe("the reconcile kit (CONN-19)", () => {
  it("passes the scripted deposit-repository vendor", async () => {
    expect(await runReconcileKit(() => vendor(), options)).toEqual({ ok: true, failures: [] });
  });

  it("passes the scripted deposit repository as an adopter gets it, on its own gone target", async () => {
    expect(await runReconcileKit(() => createScriptedDepositRepository(), { goneTarget: SCRIPTED_DEPOSIT_GONE_TARGET })).toEqual({ ok: true, failures: [] });
  });

  // Catches: the kit failing a provider that answers sent with the result a waiting caller reads (CAP-35).
  it("passes a provider that answers sent with its result, and fails a sent whose result is no object", async () => {
    const withResult = (result: unknown): ReconcileKitProvider => {
      const inner = vendor();
      return {
        ...inner,
        reconcile: async (key) => {
          const answer = await inner.reconcile!(key);
          return answer === "sent" ? ({ outcome: "sent", result } as never) : answer;
        },
      };
    };
    expect(await runReconcileKit(() => withResult({ deposit_id: "dep_01" }), options)).toEqual({ ok: true, failures: [] });
    const bare = await runReconcileKit(() => withResult("dep_01"), options);
    expect(bare.ok).toBe(false);
    expect(bare.failures.join(" ")).toContain("the answers are sent, failed or unknown");
  });

  it("fails a provider whose reconcile ignores the key", async () => {
    const repository = createScriptedDepositRepository();
    // Answers for whatever it took last, not the key it was asked about.
    const ignoresKey: ReconcileKitProvider = {
      provider: repository.provider,
      send: (effect, ctx) => (effect.target === GONE_TARGET ? Promise.reject(new Gone("gone")) : repository.send(effect, ctx)),
      reconcile: async () => (repository.deposits.size > 0 ? "sent" : "failed"),
    };
    const result = await runReconcileKit(() => ignoresKey, options);
    expect(result.ok).toBe(false);
    expect(result.failures[0]).toContain("a key never sent");
    expect(result.failures.slice(1)).toEqual([expect.stringContaining("which the vendor does not hold: nothing landed"), expect.stringContaining("nothing landed")]);
  });

  it("fails a provider that always answers failed, answers outside the closed set, or has no reconcile", async () => {
    const { send } = vendor();
    const alwaysFailed = await runReconcileKit(() => ({ provider: "x", send, reconcile: async () => "failed" }), options);
    expect(alwaysFailed.ok).toBe(false);
    expect(alwaysFailed.failures.join(" ")).toContain("answers sent for the key that names it");

    const odd = await runReconcileKit(() => ({ provider: "x", send, reconcile: async () => "done" }), options);
    expect(odd.failures.join(" ")).toContain("the answers are sent, failed or unknown");

    expect(await runReconcileKit(() => ({ provider: "x", send }), options)).toEqual({
      ok: false,
      failures: [expect.stringContaining("reconcile is not implemented")],
    });
  });

  it("fails a provider whose test mode is down, since nothing can be reconciled", async () => {
    const repository = createScriptedDepositRepository();
    repository.down = true;
    const result = await runReconcileKit(() => repository, options);
    expect(result.ok).toBe(false);
    expect(result.failures[0]).toContain("send threw (Indeterminate)");
  });
});

describe("the reconcile kit's vendor-gone case (CONN-23)", () => {
  it("fails a vendor not-found answered as Indeterminate, which retries it forever", async () => {
    const result = await runReconcileKit(() => vendor((key) => new Indeterminate({ provider: "deposit_repository", idempotency_key: key })), options);
    expect(result.failures).toEqual([expect.stringContaining("send threw Indeterminate (code indeterminate) for repo_7f3c")]);
    expect(result.failures[0]).toContain("CONN-23");
  });

  it("fails a vendor not-found answered as another error, which records it failed", async () => {
    const result = await runReconcileKit(() => vendor(() => new InternalError()), options);
    expect(result.failures).toEqual([expect.stringContaining("send threw InternalError")]);
  });

  it("fails a send that returns for a target the vendor does not hold", async () => {
    const result = await runReconcileKit(() => vendor(() => undefined), options);
    expect(result.failures).toEqual([expect.stringContaining("send returned for repo_7f3c")]);
  });

  it("fails a vendor that answers gone once and then something else on the repeat", async () => {
    let calls = 0;
    const result = await runReconcileKit(() => vendor(() => (++calls === 1 ? new Gone("gone") : new Error("Not Found"))), options);
    expect(result.failures).toEqual([expect.stringContaining("(the repeat send)")]);
  });

  it("fails a run given no gone target", async () => {
    const result = await runReconcileKit(() => vendor(), { goneTarget: " " });
    expect(result.failures).toEqual([expect.stringContaining("the vendor-gone case has no goneTarget")]);
  });
});
