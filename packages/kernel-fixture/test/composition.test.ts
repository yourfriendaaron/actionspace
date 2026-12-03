/**
 * The fixture kernel composes from its settings alone, and a kernel composed
 * with no identity provider refuses to boot (`IDN-10`): `serve` stops before
 * the runtime is built, and the sign-in the surfaces would run refuses too.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { createMemoryEnvelopePort, createMemoryInboxPort } from "@yourfriendaaron/capability";
import type { Capability } from "@yourfriendaaron/capability";
import { defineStartWorkerTask } from "@yourfriendaaron/agent-runtime";
import { kernelComposition, resetKernelComposition } from "@yourfriendaaron/kernel/composition";
import { kernelIdentity, resetKernelIdentity } from "@yourfriendaaron/kernel/identity/policy";
import { appReadScopes } from "@yourfriendaaron/kernel/identity/scopes";
import { main, provider } from "@yourfriendaaron/kernel/main";
import { kernelSurfaces, resetKernelSurfaces } from "@yourfriendaaron/kernel/surfaces/config";
import { LAB_APP, LAB_CAPABILITY_SNAPSHOT, LAB_MACHINE_GRANT, NOTES_APP, NOTES_SERVICE_SCOPES, composeFixtureKernel } from "../src/kernel.js";
import { createLabRegistry } from "../src/capabilities/lab/lab.js";
import { createLabStore } from "../src/capabilities/lab/store.js";
import { defineDrainMitigations, labMitigationSteps } from "../src/capabilities/lab/tick.js";
import { createFixtureGoogle } from "./fixture-google.js";
import { fixtureSettings, GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, MANIFEST } from "./settings.js";

// Never connected: every case here refuses before a query.
const UNREACHABLE = "postgresql://fixture:fixture@127.0.0.1:9/kernel";

const outputDirs: string[] = [];
afterAll(() => {
  for (const dir of outputDirs) rmSync(dir, { recursive: true, force: true });
});

function settings(google?: Awaited<ReturnType<typeof createFixtureGoogle>>) {
  const outputDir = mkdtempSync(join(tmpdir(), "kernel-fixture-"));
  outputDirs.push(outputDir);
  return fixtureSettings({
    databaseUrl: UNREACHABLE,
    migrationDatabaseUrl: UNREACHABLE,
    databaseRoles: { owner: "kernel_fixture_owner", runtime: "kernel_fixture_runtime", operator: "kernel_fixture_operator", readOnly: null },
    outputDir,
    logLines: [],
    ...(google === undefined ? {} : { google }),
  });
}

afterEach(() => {
  resetKernelComposition();
  resetKernelSurfaces();
  resetKernelIdentity();
});

describe("the fixture kernel's composition", () => {
  it("sets the sign-in leg from the Google settings", async () => {
    const google = await createFixtureGoogle({ clientId: GOOGLE_CLIENT_ID, clientSecret: GOOGLE_CLIENT_SECRET });
    await composeFixtureKernel(settings(google));
    expect(provider()).toMatchObject({ clientId: GOOGLE_CLIENT_ID, scopes: ["openid", "email", "profile"] });
    expect(typeof kernelSurfaces().identityProvider()).toBe("function");
    expect(kernelComposition().databaseRoles.runtime).toBe("kernel_fixture_runtime");
  });

  it("with no identity provider, refuses to serve before the runtime is built, naming IDN-10", async () => {
    await composeFixtureKernel(settings());
    expect(() => provider()).toThrow(/no identity provider is configured.*IDN-10/);
    expect(() => kernelSurfaces().identityProvider()).toThrow(/IDN-10/);
    await expect(main(["node", "main.js", "serve"])).rejects.toThrow(/IDN-10/);
  });

  it("checks the app's capability list against its committed snapshot, so a display reads only notes:read", async () => {
    await composeFixtureKernel(settings());
    const identity = kernelIdentity();
    expect(identity.capabilityCheckedApps.has("notes")).toBe(true);
    expect(appReadScopes(identity.apps[0]!, true)).toEqual(["notes:read"]);
  });
});

describe("the lab app in the fixture kernel (journey J2)", () => {
  const LAB_BASE_URL = "https://lab.fixture.example.com";
  const LAB_CALLBACK = `${LAB_BASE_URL}/auth/callback`;

  it("serves lab under its own app record, base URL and client, its capability list checked against its snapshot", async () => {
    const base = settings();
    await composeFixtureKernel({
      ...base,
      manifest: {
        ...MANIFEST,
        apps: [...MANIFEST.apps, { name: LAB_APP.name, base_url: LAB_BASE_URL }],
        resources: [...MANIFEST.resources, LAB_BASE_URL],
        clients: [...MANIFEST.clients, { id: LAB_APP.name, kind: "app", redirect_uris: [LAB_CALLBACK] }],
        hostnames: [...MANIFEST.hostnames, "lab.fixture.example.com"],
      },
      apps: [NOTES_APP, LAB_APP],
      capabilitySnapshots: { notes: [{ name: "list_notes", required_scope: "notes:read", side_effects: ["read"] }, { name: "write_note", required_scope: "notes:write", side_effects: ["write"] }], [LAB_APP.name]: LAB_CAPABILITY_SNAPSHOT },
      machineGrants: [{ app: NOTES_APP.name, scopes: NOTES_SERVICE_SCOPES }, LAB_MACHINE_GRANT],
    });
    const identity = kernelIdentity();
    expect(identity.apps.map((app) => app.name)).toEqual(["notes", "lab"]);
    expect(identity.capabilityCheckedApps.has(LAB_APP.name)).toBe(true);
    // `JWT-18a`: each app its own audience, distinct from every other's.
    const manifest = identity.manifest();
    const lab = manifest.apps.find((app) => app.name === LAB_APP.name);
    expect(lab?.base_url).toBe(LAB_BASE_URL);
    expect(new Set(manifest.apps.map((app) => app.base_url)).size).toBe(manifest.apps.length);
    expect(manifest.clients.find((client) => client.id === LAB_APP.name)?.redirect_uris).toEqual([LAB_CALLBACK]);
  });

  it("keeps the lab snapshot equal to the registry the app serves (CAP-14)", () => {
    const store = createLabStore();
    const now = () => new Date();
    const registry = createLabRegistry({ store, now, newId: (prefix) => `${prefix}_1` });
    // The whole registry the app serves: its own capabilities, `start_worker_task` and its tick's drain beside them.
    const envelope = createMemoryEnvelopePort();
    registry.define(defineStartWorkerTask({ z, app: LAB_APP.name, envelope, registry }) as unknown as Capability<z.ZodType, z.ZodType>);
    const unused = async (): Promise<never> => {
      throw new Error("not reached");
    };
    registry.define(
      defineDrainMitigations({
        kernel: { listMandates: unused, openMitigationEnvelope: unused },
        envelope,
        inbox: createMemoryInboxPort(),
        app: LAB_APP.name,
        logger: { internal: () => undefined } as never,
        now,
        steps: labMitigationSteps({ store, now, release: unused }),
      }) as unknown as Capability<z.ZodType, z.ZodType>,
    );
    const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);
    const served = (registry.serialize() as { name: string; required_scope: string | null; side_effects: string[] }[])
      .map((cap) => ({ name: cap.name, required_scope: cap.required_scope, side_effects: [...cap.side_effects].sort() }))
      .sort(byName);
    expect(served).toEqual([...LAB_CAPABILITY_SNAPSHOT].sort(byName));
  });
});
