/**
 * The account-standing gate: an enabled answer reused for the fresh window,
 * concurrent asks shared, a refusal never cached, and a provider outage
 * bounded by the grace and the deadline, never read as a refusal.
 */
import { captureLogger } from "@yourfriendaaron/capability/testing";
import { describe, expect, it } from "vitest";
import { AccountDirectoryUnavailable, createAccountGate } from "../src/identity/account-standing.js";
import { KERNEL_LOG_EVENTS } from "../src/log-events.js";
import type { AccountDirectory, AccountStanding } from "../src/identity/account-standing.js";

function fixture(initial: AccountStanding | "down" | "hang") {
  let at = 0;
  let answer = initial;
  let asks = 0;
  const directory: AccountDirectory = {
    provider: "fixture",
    standing: async () => {
      asks += 1;
      if (answer === "down") throw new Error("down");
      if (answer === "hang") return new Promise<AccountStanding>(() => undefined);
      return answer;
    },
  };
  const gate = createAccountGate(directory, captureLogger(), { now: () => at, freshMs: 1_000, graceMs: 10_000, deadlineMs: 20 });
  return {
    gate,
    asks: () => asks,
    set: (next: AccountStanding | "down" | "hang") => {
      answer = next;
    },
    advance: (ms: number) => {
      at += ms;
    },
  };
}

describe("createAccountGate", () => {
  it("reuses an enabled answer inside the fresh window and asks again after it", async () => {
    const f = fixture("enabled");
    expect(await f.gate.verdict("p")).toBe("enabled");
    f.set("disabled");
    f.advance(999);
    expect(await f.gate.verdict("p")).toBe("enabled");
    expect(f.asks()).toBe(1);
    f.advance(1);
    expect(await f.gate.verdict("p")).toBe("refused");
  });

  it("shares one ask among concurrent verdicts for one person", async () => {
    const f = fixture("enabled");
    await Promise.all([f.gate.verdict("p"), f.gate.verdict("p"), f.gate.verdict("p")]);
    expect(f.asks()).toBe(1);
  });

  it("never caches a refusal, and a refusal clears the grace", async () => {
    const f = fixture("enabled");
    await f.gate.verdict("p");
    f.advance(1_000);
    f.set("absent");
    expect(await f.gate.verdict("p")).toBe("refused");
    f.set("down");
    expect(await f.gate.verdict("p")).toBe("unavailable");
  });

  it("lets an outage through inside the grace of the last enabled answer, then is unavailable", async () => {
    const f = fixture("enabled");
    await f.gate.verdict("p");
    f.set("down");
    f.advance(9_999);
    expect(await f.gate.verdict("p")).toBe("enabled");
    f.advance(1);
    expect(await f.gate.verdict("p")).toBe("unavailable");
  });

  it("is unavailable, not refused, for a person never seen enabled, and for a hang past the deadline", async () => {
    expect(await fixture("down").gate.verdict("p")).toBe("unavailable");
    expect(await fixture("hang").gate.verdict("p")).toBe("unavailable");
  });

  it("settles and disarms its deadline when a directory throws before returning a promise", async () => {
    const unhandled: unknown[] = [];
    const record = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", record);
    try {
      const directory: AccountDirectory = {
        provider: "fixture",
        standing: () => {
          throw new Error("thrown before any promise");
        },
      };
      const gate = createAccountGate(directory, captureLogger(), { deadlineMs: 5 });
      expect(await gate.verdict("p")).toBe("unavailable");
      // real time: the 5 ms deadline passes, so an armed timer would have rejected by now
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", record);
    }
  });

  it("logs each unanswered ask with the provider and the error's name, never its text", async () => {
    const logger = captureLogger({ events: KERNEL_LOG_EVENTS });
    const directory: AccountDirectory = {
      provider: "fixture",
      standing: async () => {
        throw new AccountDirectoryUnavailable("Bearer secret-token leaked into a message");
      },
    };
    const gate = createAccountGate(directory, logger, { deadlineMs: 50 });
    expect(await gate.verdict("p")).toBe("unavailable");
    expect(logger.lines).toEqual([
      { event: "account_standing_unavailable", level: "warn", uncatalogued: false, fields: { provider: "fixture", reason: "AccountDirectoryUnavailable" } },
    ]);
  });
});
