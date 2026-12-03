/**
 * The `DATA-21` session gate is the WIRED PORT, not the declaration: the
 * table policies starve any statement without the setting, including a
 * handler-checked rule (an erasure capability) that declares no form. The
 * declaration's refusals are in `visibility-wiring.test.ts`.
 */
import { describe, expect, it } from "vitest";
import { Registry, createInvoker } from "../src/index.js";
import type { VisibilitySession } from "../src/index.js";
import { descriptor, meta, testContext, testPorts } from "./helpers.js";

/** A capability that declares no visibility form at all. */
const undeclared = () => new Registry().define(descriptor());

/** A session that records its calls, so "was it begun" is observable. */
function session() {
  const began: { effectiveSub: string; bypass: boolean; unit: unknown }[] = [];
  const visibilitySession: VisibilitySession = {
    begin: async (args) => {
      began.push({
        effectiveSub: args.effectiveSub,
        bypass: args.bypass,
        unit: args.unit,
      });
    },
  };
  return { visibilitySession, began };
}

describe("DATA-21, the transaction-local identity is set whenever the app wires it", () => {
  it("begins the session for a capability that declares no visibility form", async () => {
    const { visibilitySession, began } = session();
    const { ports } = testPorts({ visibilitySession });

    const out = await createInvoker(ports)(
      undeclared(),
      { name: "Acme" },
      testContext(),
      meta,
    );

    expect(out).toMatchObject({ firm: { name: "Acme" } });
    // Once, with the effective principal, the scope-decided bypass flag, and the open unit.
    expect(began).toHaveLength(1);
    expect(began[0]).toMatchObject({ effectiveSub: "usr_alice", bypass: false });
    expect(began[0]?.unit).toBeDefined();
  });

  it("begins nothing when the app wired no session, and still runs", async () => {
    // An app with no policies wires nothing and is not refused; only the session differs from the case above.
    const { ports, rec } = testPorts();
    const out = await createInvoker(ports)(undeclared(), { name: "Acme" }, testContext(), meta);
    expect(out).toMatchObject({ firm: { name: "Acme" } });
    expect(rec.units).toHaveLength(1);
    expect(rec.units[0]?.ended).toBe("commit");
  });
});

describe("AUD-16 under DATA-21, the before side is read under the session", () => {
  it("begins the session before the before reader runs", async () => {
    const { visibilitySession, began } = session();
    const { ports, rec } = testPorts({ visibilitySession });
    const cap = new Registry().define(
      descriptor({
        audit_state: {
          fields: ["name"],
          // Under row-level security the read sees no rows without the identity.
          before: () => {
            if (began.length !== 1) throw new Error("read with no identity");
            return { record: { name: "prior" } };
          },
        },
      }),
    );

    await createInvoker(ports)(cap, { name: "Acme" }, testContext(), meta);

    expect(rec.rows[0]?.result).toBe("success");
    expect(rec.rows[0]?.before).toBeDefined();
    expect(rec.logs.map((l) => l.event)).not.toContain("audit_state_side_failed");
  });

  it("fails the call without reading the before side when the session cannot begin", async () => {
    let reads = 0;
    const visibilitySession: VisibilitySession = {
      begin: async () => {
        throw new Error("set_config failed");
      },
    };
    const { ports, rec } = testPorts({ visibilitySession });
    const cap = new Registry().define(
      descriptor({
        audit_state: {
          fields: ["name"],
          before: () => {
            reads += 1;
            return { record: { name: "prior" } };
          },
        },
      }),
    );

    await expect(
      createInvoker(ports)(cap, { name: "Acme" }, testContext(), meta),
    ).rejects.toThrow("set_config failed");
    expect(reads).toBe(0);
    expect(rec.units[0]?.ended).toBe("rollback");
    expect(rec.rows[0]?.result).toBe("error");
  });
});
