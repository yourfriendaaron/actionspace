/**
 * The package's own source-reach exemptions (`CAP-08`): a walk of the kernel
 * as an adopter installs it, its shipped `dist` under
 * `node_modules/@yourfriendaaron/kernel`, held to its capabilities' rows,
 * passes with `KERNEL_REACH_NOT_OWED` and with nothing less.
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { Registry } from "@yourfriendaaron/capability";
import { checkSourceReach, readPackageSource } from "@yourfriendaaron/conformance/source-reach";
import type { ReachPackage, SourceReachRow } from "@yourfriendaaron/conformance/source-reach";
import { declareKernelCapabilities } from "../src/capabilities/declare.js";
import { KERNEL_REACH_NOT_OWED, kernelReachNotOwedFor } from "../src/conformance.js";
import { createClientSecretMac } from "../src/protocol/client-secret-mac.js";
import { configureFixtureIdentity } from "./identity-fixture.js";

const PACKAGE_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const root = mkdtempSync(join(tmpdir(), "kernel-reach-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** The package as an adopter's `node_modules` holds it: its built `dist`, read by the pack. */
function installed(): ReachPackage {
  const scope = join(root, "node_modules", "@yourfriendaaron");
  mkdirSync(scope, { recursive: true });
  symlinkSync(PACKAGE_DIR, join(scope, "kernel"));
  return readPackageSource(root, "@yourfriendaaron/kernel");
}

function snapshot(): SourceReachRow[] {
  configureFixtureIdentity();
  const registry = new Registry();
  declareKernelCapabilities(
    { freeze: { isFrozen: async () => false }, clientSecretMac: createClientSecretMac({ current: Buffer.alloc(32, 7) }) },
    registry,
  );
  return registry.serialize();
}

describe("the kernel's source-reach exemptions", () => {
  const kernel = installed();
  const rows = snapshot();
  const walk = (notOwed: readonly (typeof KERNEL_REACH_NOT_OWED)[number][]) =>
    checkSourceReach({ files: new Map(), snapshot: rows, packages: [kernel], notOwed: [...notOwed] });

  it("passes a walk of the shipped package held to every kernel capability", () => {
    const verdict = walk(KERNEL_REACH_NOT_OWED);
    expect(verdict.findings).toEqual([]);
    expect(verdict.ok).toBe(true);
  });

  // One walk per entry, each its own test, so the count of entries never adds up against one test's ceiling.
  it.each(KERNEL_REACH_NOT_OWED.map((left) => [left.capability, left] as const))("fails the walk when %s's entry is left out", (_, left) => {
    const verdict = walk(KERNEL_REACH_NOT_OWED.filter((entry) => entry !== left));
    expect(verdict.findings.map((finding) => [finding.kind, finding.capability, finding.fact])).toEqual([
      ["undeclared", left.capability, "destructive"],
    ]);
  });

  it("gives an app serving some of the capabilities only their entries, so none is stale", () => {
    const served = ["revoke_role", "read_spend_policy", "invite_nobody"];
    expect(kernelReachNotOwedFor(served).map((entry) => entry.capability)).toEqual(["revoke_role", "read_spend_policy"]);
    const verdict = checkSourceReach({
      files: new Map(),
      snapshot: rows.filter((row) => served.includes(row.name)),
      packages: [kernel],
      notOwed: kernelReachNotOwedFor(served),
    });
    expect(verdict.findings).toEqual([]);
  });
});
