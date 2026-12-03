/**
 * The kernel's reading of the app declarations (`ARCH-26`): production's
 * migrate leaves out an app declared not to deploy, and only an app whose
 * role split makes its drain role gets the control-table grants.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { DiscoveredApp } from "@yourfriendaaron/capability/app-declarations";
import { DECLARED_APPS, migratedApps, runsOnControlTables } from "../src/config/apps.js";

const held = (deploy: boolean): DiscoveredApp => {
  const declared = DECLARED_APPS.find((app) => app.kind === "app");
  if (declared === undefined) throw new Error("the canary declares no app");
  return { ...declared, name: "pending", production: { ...declared.production, deploy } };
};

describe("migratedApps", () => {
  it("leaves out of production's migrate an app declared not to deploy, and keeps it locally", () => {
    const apps = [...DECLARED_APPS, held(false)];
    expect(migratedApps(apps, "production").map((app) => app.name)).not.toContain("pending");
    expect(migratedApps(apps, "local").map((app) => app.name)).toContain("pending");
    expect(migratedApps(apps, "production").every((app) => app.kind === "app")).toBe(true);
  });
});

describe("runsOnControlTables", () => {
  it("is true only for an app whose role split makes its drain role", () => {
    const runs = DECLARED_APPS.filter((app) => app.kind === "app" && runsOnControlTables(app));
    expect(runs.length).toBeGreaterThan(0);
    expect(runs.length).toBeLessThan(DECLARED_APPS.filter((app) => app.kind === "app").length);
  });

  it("reads the role split as the migrate runner does, in any case and quoted", () => {
    const directory = mkdtempSync(join(tmpdir(), "canary-role-split-"));
    try {
      mkdirSync(join(directory, "migrations"));
      const app = { ...held(true), directory };
      writeFileSync(join(directory, "migrations", "role-split.sql"), 'create role "pending_audit_drain" NOLOGIN;\n');
      expect(runsOnControlTables(app)).toBe(true);
      writeFileSync(join(directory, "migrations", "role-split.sql"), "CREATE ROLE pending_audit_drain_old NOLOGIN;\n");
      expect(runsOnControlTables(app)).toBe(false);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
