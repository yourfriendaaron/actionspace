/**
 * `AUD-06` 6d's tokenless map, read back through the write validator: every
 * operator subject and one the kernel names nowhere, against every action the
 * kernel's registry audits and every `kernel.` action its source writes. The
 * actions the validator admits with a null token id for the unnamed subject
 * are exactly `TOKENLESS_PRE_AUTH_ACTIONS`, and the further pairs it admits
 * for a named operator are exactly `TOKENLESS_OPERATOR_ACTIONS`: the exports
 * an adopter records the map from. A pair the validator admits that the
 * exports leave out, or the reverse, fails.
 */

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Registry } from "@yourfriendaaron/capability";
import type { AuditEnvelope } from "@yourfriendaaron/capability";
import { describe, expect, it } from "vitest";
import { declareKernelCapabilities } from "../src/capabilities/declare.js";
import { TOKENLESS_OPERATOR_ACTIONS, TOKENLESS_PRE_AUTH_ACTIONS, validateEnvelope } from "../src/db/audit/write.js";
import { createClientSecretMac } from "../src/protocol/client-secret-mac.js";
import { configureFixtureIdentity } from "./identity-fixture.js";

const SRC = fileURLToPath(new URL("../src", import.meta.url));

/** A subject the kernel names nowhere: what it admits, it admits for any principal. */
const UNNAMED = "operator:other";

function auditedActions(): string[] {
  configureFixtureIdentity();
  const registry = new Registry();
  declareKernelCapabilities(
    { freeze: { isFrozen: async () => false }, clientSecretMac: createClientSecretMac({ current: Buffer.alloc(32, 7) }) },
    registry,
  );
  return registry.serialize().map((capability) => capability.audit_action);
}

/** Every `kernel.<action>` and `operator:<name>` written in the package's source. */
function sourceNames(): { actions: string[]; subjects: string[] } {
  const actions = new Set<string>();
  const subjects = new Set<string>();
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.tsx?$/.test(entry.name)) {
        const text = readFileSync(full, "utf8");
        for (const match of text.matchAll(/\bkernel\.[a-z0-9_]+/g)) actions.add(match[0]);
        for (const match of text.matchAll(/\boperator:[a-z0-9-]+/g)) subjects.add(match[0]);
      }
    }
  };
  walk(SRC);
  return { actions: [...actions], subjects: [...subjects] };
}

function tokenless(sub: string, action: string): AuditEnvelope {
  return {
    id: "aud_01HXMPLETESTTESTTESTTEST",
    ts: "2026-09-15T10:00:00Z",
    app: "kernel",
    build_stamp: "a1b2c3d4.0f1e2d3c4b5a.9f8e7d6c5b4a",
    action,
    result: "success",
    surface: "cli",
    principal: { sub, type: "service", jti: null },
    acting_for: { sub, type: "service" },
    resource: { type: "kernel.service_principal" },
    request: { id: "req_01HXMPLETESTTESTTESTTEST3", correlation_id: "cor_01HXMPLETESTTESTTESTTEST4" },
  };
}

function admits(envelope: AuditEnvelope): boolean {
  try {
    validateEnvelope(envelope);
    return true;
  } catch {
    return false;
  }
}

/** What the validator admits with a null token id, split as the exports are. */
function sweep(): { anySubject: string[]; operatorPairs: string[] } {
  const names = sourceNames();
  const subjects = [...new Set([...names.subjects, UNNAMED])];
  const actions = [...new Set([...auditedActions(), ...names.actions])];
  const anySubject = actions.filter((action) => admits(tokenless(UNNAMED, action)));
  const operatorPairs: string[] = [];
  for (const sub of subjects) {
    for (const action of actions) {
      if (!anySubject.includes(action) && admits(tokenless(sub, action))) operatorPairs.push(`${sub} ${action}`);
    }
  }
  return { anySubject: anySubject.sort(), operatorPairs: operatorPairs.sort() };
}

describe("the tokenless map (AUD-06 6d)", () => {
  const admitted = sweep();

  it("admits a null token id for any principal on exactly the exported pre-authentication actions", () => {
    expect(admitted.anySubject.length).toBeGreaterThan(5);
    expect([...TOKENLESS_PRE_AUTH_ACTIONS]).toEqual(admitted.anySubject);
  });

  it("admits a null token id for a named operator on exactly the exported (subject, action) pairs", () => {
    expect(admitted.operatorPairs.length).toBeGreaterThan(5);
    expect(TOKENLESS_OPERATOR_ACTIONS.map(([sub, action]) => `${sub} ${action}`).sort()).toEqual(admitted.operatorPairs);
  });

  it("is frozen copies, so an adopter cannot widen what the validator admits", () => {
    expect(Object.isFrozen(TOKENLESS_PRE_AUTH_ACTIONS)).toBe(true);
    expect(Object.isFrozen(TOKENLESS_OPERATOR_ACTIONS)).toBe(true);
    expect(TOKENLESS_OPERATOR_ACTIONS.every((pair) => Object.isFrozen(pair))).toBe(true);
    expect(admits(tokenless(UNNAMED, "kernel.grant_role"))).toBe(false);
  });
});
