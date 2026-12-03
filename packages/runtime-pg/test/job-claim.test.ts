/**
 * `claimSubject` (`ARCH-22l`) over a recording database, with no server: a
 * release that failed is sent again on the next call, a sweep that failed
 * gives the subject back, and a unit's handle is refused before anything is
 * sent. The lease itself is proven on a real server in
 * `test/live/subject-claims.test.ts`.
 */
import { describe, expect, it } from "vitest";
import { claimSubject, createPgDomainHandles, forwardGroup, pgHandleOf } from "../src/index.js";
import type { Queryable } from "../src/index.js";

type Statement = "claim" | "sweep" | "release";

const kindOf = (text: string): Statement => (text.startsWith("INSERT") ? "claim" : text.includes("SKIP LOCKED") ? "sweep" : "release");

function recording(options: { fail?: Partial<Record<Statement, number>> } = {}) {
  const sent: Statement[] = [];
  const failures = { claim: 0, sweep: 0, release: 0, ...options.fail };
  const db: Queryable = {
    query: async (text) => {
      const kind = kindOf(text.trim());
      sent.push(kind);
      if (failures[kind] > 0) {
        failures[kind] -= 1;
        throw new Error(`connection reset during the ${kind}`);
      }
      return { rows: kind === "claim" ? [{ "?column?": 1 }] : [] };
    },
  };
  return { db, sent };
}

describe("claimSubject's release", () => {
  it("sends the release again after it failed, and once more never after it held", async () => {
    const { db, sent } = recording({ fail: { release: 1 } });
    const release = await claimSubject(db, { job: "digest", subject: "usr_a", leaseSeconds: 60 });
    expect(release).toBeDefined();
    await expect(release?.()).rejects.toThrow(/during the release/);
    await release?.();
    await release?.();
    expect(sent).toEqual(["claim", "sweep", "release", "release"]);
  });

  it("sweeps the job's expired leases after the claim, and gives the subject back when the sweep fails", async () => {
    const { db, sent } = recording({ fail: { sweep: 1 } });
    await expect(claimSubject(db, { job: "digest", subject: "usr_a", leaseSeconds: 60 })).rejects.toThrow(/during the sweep/);
    expect(sent).toEqual(["claim", "sweep", "release"]);
  });
});

describe("claimSubject's database", () => {
  it("refuses a unit's handle, and a wrapper forwarding one, before sending anything", async () => {
    const { db, sent } = recording();
    const handles = createPgDomainHandles({ connect: async () => ({ ...db, release: async () => undefined }) });
    for (const read_only of [true, false]) {
      const unit = await handles.begin({ domain: "jobs", read_only });
      const handle = pgHandleOf(unit);
      await expect(claimSubject(handle, { job: "digest", subject: "usr_a", leaseSeconds: 60 })).rejects.toThrow(/never a unit of work's handle/);
      const wrapper = forwardGroup({ query: (text, values) => handle.query(text, values) }, handle);
      await expect(claimSubject(wrapper, { job: "digest", subject: "usr_a", leaseSeconds: 60 })).rejects.toThrow(/never a unit of work's handle/);
      await unit.rollback();
    }
    expect(sent).toEqual([]);
  });
});
