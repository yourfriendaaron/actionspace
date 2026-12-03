/**
 * `KERNEL_SURFACE_OMISSIONS` against the surface matrix of a kernel declaring
 * every area (`CAP-15`): every cell a `surfaces` list leaves off, but `mcp`,
 * is listed under its capability, and every listed surface is such a cell.
 */

import { Registry } from "@yourfriendaaron/capability";
import { describe, expect, it } from "vitest";
import { declareKernelCapabilities } from "../src/capabilities/declare.js";
import { KERNEL_SURFACE_OMISSIONS } from "../src/conformance.js";
import { createClientSecretMac } from "../src/protocol/client-secret-mac.js";
import { configureFixtureIdentity } from "./identity-fixture.js";

function omittedCells(): string[] {
  configureFixtureIdentity();
  const registry = new Registry();
  declareKernelCapabilities({ freeze: { isFrozen: async () => false }, clientSecretMac: createClientSecretMac({ current: Buffer.alloc(32, 7) }) }, registry);
  const cells: string[] = [];
  for (const row of registry.surfaceMatrix() as unknown as Record<string, unknown>[]) {
    for (const [surface, cell] of Object.entries(row)) {
      if (surface === "capability" || surface === "mcp") continue;
      const { fact, offered } = cell as { fact?: unknown; offered?: unknown };
      if (fact === "declared" && offered === false) cells.push(`${String(row["capability"])} ${surface}`);
    }
  }
  return cells.sort();
}

describe("the kernel's surface omissions (CAP-15)", () => {
  it("records exactly the cells the kernel's surfaces lists leave off", () => {
    const cells = omittedCells();
    expect(cells.length).toBeGreaterThan(50);
    const listed = KERNEL_SURFACE_OMISSIONS.flatMap(({ capability, off }) => off.map((surface) => `${capability} ${surface}`)).sort();
    expect(listed).toEqual(cells);
  });

  it("names each capability once, with a reason, and is frozen", () => {
    const names = KERNEL_SURFACE_OMISSIONS.map(({ capability }) => capability);
    expect(new Set(names).size).toBe(names.length);
    expect(KERNEL_SURFACE_OMISSIONS.every(({ why }) => why.trim() !== "")).toBe(true);
    expect(Object.isFrozen(KERNEL_SURFACE_OMISSIONS)).toBe(true);
    expect(KERNEL_SURFACE_OMISSIONS.every((entry) => Object.isFrozen(entry) && Object.isFrozen(entry.off))).toBe(true);
  });
});
