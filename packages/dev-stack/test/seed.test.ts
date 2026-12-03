/** The seed runner (`contracts/guides/environments.md` "The local real stack") against the in-memory port. */
import { describe, expect, it } from "vitest";
import { loadEnvironmentManifest } from "@yourfriendaaron/capability";
import type { EnvironmentManifest } from "@yourfriendaaron/capability";
import { InMemorySeedPort, SeedRefused, runSeed, standInIdentities } from "../src/index.js";
import type { SeedPort } from "../src/index.js";

function source(): EnvironmentManifest {
  return {
    environment: "local",
    issuer: "https://kernel.dev.acme.test",
    apps: [{ name: "ledger", base_url: "https://ledger.dev.acme.test" }],
    resources: ["https://ledger.dev.acme.test"],
    clients: [{ id: "desktop-host", kind: "native", redirect_uris: ["http://127.0.0.1:8976/callback"] }],
    hostnames: ["kernel.dev.acme.test", "ledger.dev.acme.test"],
    identity_provider: {
      kind: "local_stand_in",
      relying_party: { client_id: "kernel-local", redirect_uri: "https://kernel.dev.acme.test/authorize/callback" },
    },
    seed: {
      identities: [
        { id: "admin", purpose: "Operator paths", grants: ["admin"] },
        { id: "user", purpose: "Ordinary use", grants: ["member"] },
        { id: "no-grant", purpose: "Refusal paths", grants: [] },
      ],
      clients: [{ id: "desktop-host", purpose: "Connector flows", grants: ["ledger:read"] }],
    },
    secrets: [],
  };
}

function load(edit: (m: EnvironmentManifest) => void = () => undefined): Readonly<EnvironmentManifest> {
  const m = source();
  edit(m);
  return loadEnvironmentManifest(m, { productionHostnames: ["kernel.acme.example.com"] });
}

describe("runSeed", () => {
  it("creates the identities and clients under the stand-in's subjects", async () => {
    const port = new InMemorySeedPort();
    const manifest = load();
    const summary = await runSeed(manifest, port);
    expect(summary).toEqual({
      identities: [
        { id: "admin", change: "created" },
        { id: "user", change: "created" },
        { id: "no-grant", change: "created" },
      ],
      clients: [{ id: "desktop-host", change: "created" }],
      removedIdentities: [],
      removedClients: [],
    });
    expect([...port.identities.keys()]).toEqual(standInIdentities(manifest).map((i) => i.sub));
    expect(port.identities.get("admin")?.grants).toEqual(["admin"]);
    expect(port.clients.get("desktop-host")?.grants).toEqual(["ledger:read"]);
  });

  it("keeps a no-grant identity with zero grants", async () => {
    const port = new InMemorySeedPort();
    await runSeed(load(), port);
    expect(port.identities.get("no-grant")?.grants).toEqual([]);
  });

  it("changes nothing on a second run", async () => {
    const port = new InMemorySeedPort();
    await runSeed(load(), port);
    const before = JSON.stringify([...port.identities, ...port.clients]);
    const second = await runSeed(load(), port);
    expect(second.identities.every((e) => e.change === "unchanged")).toBe(true);
    expect(second.clients.every((e) => e.change === "unchanged")).toBe(true);
    expect(second.removedIdentities).toEqual([]);
    expect(second.removedClients).toEqual([]);
    expect(JSON.stringify([...port.identities, ...port.clients])).toBe(before);
  });

  it("updates changed grants to exactly the manifest's", async () => {
    const port = new InMemorySeedPort();
    await runSeed(load(), port);
    const summary = await runSeed(
      load((m) => {
        m.seed!.identities[1]!.grants = ["member", "billing"];
        m.seed!.identities[0]!.grants = [];
      }),
      port,
    );
    expect(summary.identities.map((e) => e.change)).toEqual(["updated", "updated", "unchanged"]);
    expect(port.identities.get("user")?.grants).toEqual(["member", "billing"]);
    expect(port.identities.get("admin")?.grants).toEqual([]);
  });

  it("removes a seed entry the manifest no longer lists", async () => {
    const port = new InMemorySeedPort();
    await runSeed(load(), port);
    const summary = await runSeed(
      load((m) => {
        m.seed!.identities = m.seed!.identities.filter((i) => i.id !== "user");
        m.seed!.clients = [];
      }),
      port,
    );
    expect(summary.removedIdentities).toEqual(["user"]);
    expect(summary.removedClients).toEqual(["desktop-host"]);
    expect([...port.identities.keys()]).toEqual(["admin", "no-grant"]);
    expect(port.clients.size).toBe(0);
  });

  it("refuses a manifest that is not local", async () => {
    const port = new InMemorySeedPort();
    const manifest = { ...load(), environment: "production" } as Readonly<EnvironmentManifest>;
    await expect(runSeed(manifest, port)).rejects.toMatchObject({
      name: "SeedRefused",
      reason: "environment_not_local",
    });
    expect(port.identities.size).toBe(0);
  });

  it("refuses a tenant-connected manifest before the port is called", async () => {
    const port = new InMemorySeedPort();
    const manifest = {
      ...load(),
      identity_provider: { kind: "tenant" },
    } as unknown as Readonly<EnvironmentManifest>;
    await expect(runSeed(manifest, port)).rejects.toMatchObject({
      name: "SeedRefused",
      reason: "identity_provider_tenant",
    });
    expect(port.identities.size).toBe(0);
    expect(port.clients.size).toBe(0);
  });

  it("refuses a manifest with no seed", async () => {
    const port = new InMemorySeedPort();
    const manifest = load((m) => {
      delete m.seed;
    });
    const refusal = await runSeed(manifest, port).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(SeedRefused);
    expect((refusal as SeedRefused).reason).toBe("no_seed");
    expect(port.identities.size).toBe(0);
  });

  it("refuses a seeded identity the stand-in cannot present, before the port is called", async () => {
    const port = new InMemorySeedPort();
    const manifest = load((m) => {
      m.seed?.identities.push({ id: "not a token", purpose: "Refusal paths", grants: [] });
    });
    const refusal = await runSeed(manifest, port).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(SeedRefused);
    expect((refusal as SeedRefused).reason).toBe("seeded_identity_invalid");
    expect((refusal as SeedRefused).message).not.toContain("not a token");
    expect(port.identities.size).toBe(0);
    expect(port.clients.size).toBe(0);
  });

  it("passes on an ensure the port rejects for a row the seed does not own, having removed nothing", async () => {
    const memory = new InMemorySeedPort();
    await runSeed(load(), memory);
    const removed: string[] = [];
    const port: SeedPort = {
      listSeededIdentities: () => memory.listSeededIdentities(),
      listSeededClients: () => memory.listSeededClients(),
      ensureIdentity: (record) =>
        record.id === "user" ? Promise.reject(new Error("not a seed-owned row")) : memory.ensureIdentity(record),
      ensureClient: (record) => memory.ensureClient(record),
      removeIdentity: (sub) => {
        removed.push(sub);
        return memory.removeIdentity(sub);
      },
      removeClient: (id) => {
        removed.push(id);
        return memory.removeClient(id);
      },
    };
    const dropped = load((m) => {
      m.seed?.identities.pop();
      if (m.seed !== undefined) m.seed.clients = [];
    });
    await expect(runSeed(dropped, port)).rejects.toThrow("not a seed-owned row");
    expect(removed).toEqual([]);
  });

  it("propagates a port failure and a rerun completes the seed", async () => {
    const memory = new InMemorySeedPort();
    let fail = true;
    const port: SeedPort = {
      listSeededIdentities: () => memory.listSeededIdentities(),
      listSeededClients: () => memory.listSeededClients(),
      ensureIdentity: (record) => memory.ensureIdentity(record),
      ensureClient: (record) => {
        if (fail) {
          return Promise.reject(new Error("kernel unavailable"));
        }
        return memory.ensureClient(record);
      },
      removeIdentity: (sub) => memory.removeIdentity(sub),
      removeClient: (id) => memory.removeClient(id),
    };
    await expect(runSeed(load(), port)).rejects.toThrow("kernel unavailable");
    fail = false;
    const summary = await runSeed(load(), port);
    expect(summary.clients).toEqual([{ id: "desktop-host", change: "created" }]);
    expect(summary.identities.every((e) => e.change === "unchanged")).toBe(true);
  });
});
