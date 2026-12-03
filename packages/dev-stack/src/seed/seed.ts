/**
 * The seed runner (`contracts/guides/environments.md` "The local real stack"): writes the local
 * manifest's seeded identities and clients through a port the adopter's kernel
 * implements, so every boot rebuilds exactly the manifest's seed. Synthetic
 * fixtures only (`SEC-20`). Reports identifiers, never values (`SEC-05`).
 */

import type { EnvironmentManifest } from "@yourfriendaaron/capability";
import { StandInRefused, standInIdentities } from "../identity-provider/config.js";

/** What the adopter's kernel stores for one seeded identity or client. */
export interface SeedRecord {
  /** An identity's kernel subject (the stand-in's `sub`), or a client's id. */
  id: string;
  purpose: string;
  /** The exact grants held: a grant not listed here is not held. Empty for a no-grant user. */
  grants: readonly string[];
}

/** What an ensure call did to the stored record. */
export type SeedChange = "created" | "updated" | "unchanged";

/**
 * The seed state the adopter's kernel exposes to the runner. Every method acts
 * on seed-owned rows only: a kernel keeps its own record of which rows the seed
 * created, and never lists, changes or removes a row it did not. An ensure
 * whose id is held by a row the seed does not own rejects and leaves that row
 * as it is; the runner passes the rejection on.
 */
export interface SeedPort {
  /** Subjects of the seed-owned identities now stored. */
  listSeededIdentities(): Promise<readonly string[]>;
  /** Ids of the seed-owned clients now stored. */
  listSeededClients(): Promise<readonly string[]>;
  /** Make the seed-owned identity exist with exactly these grants. */
  ensureIdentity(record: SeedRecord): Promise<SeedChange>;
  /** Make the seed-owned client exist with exactly these grants. */
  ensureClient(record: SeedRecord): Promise<SeedChange>;
  /** Remove a seed-owned identity and its grants. */
  removeIdentity(sub: string): Promise<void>;
  /** Remove a seed-owned client and its grants. */
  removeClient(id: string): Promise<void>;
}

export const SEED_REFUSALS = ["environment_not_local", "identity_provider_tenant", "no_seed", "seeded_identity_invalid"] as const;
export type SeedRefusalReason = (typeof SEED_REFUSALS)[number];

/** The seed will not run. The message names the rule, never a manifest value (`SEC-05`). */
export class SeedRefused extends Error {
  readonly reason: SeedRefusalReason;

  constructor(reason: SeedRefusalReason, message: string) {
    super(`seed refused (${reason}): ${message}`);
    this.name = "SeedRefused";
    this.reason = reason;
  }
}

export interface SeedEnsured {
  id: string;
  change: SeedChange;
}

/** Identifiers only. */
export interface SeedSummary {
  identities: SeedEnsured[];
  clients: SeedEnsured[];
  removedIdentities: string[];
  removedClients: string[];
}

/**
 * Apply the manifest's seed through the port: identities, then clients, then
 * the removal of seed-owned rows the manifest no longer lists. Running it again
 * on an unchanged manifest changes nothing. Throws `SeedRefused`, before the
 * port is called, unless the manifest is `local`, carries a seed, and every
 * seeded identity has an id the stand-in can present; a port failure
 * propagates and leaves the seed partly applied, which the next run completes.
 */
export async function runSeed(
  manifest: Readonly<EnvironmentManifest>,
  port: SeedPort,
): Promise<SeedSummary> {
  if (manifest.environment !== "local") {
    throw new SeedRefused("environment_not_local", "environment is not local");
  }
  if (manifest.identity_provider.kind === "tenant") {
    throw new SeedRefused("identity_provider_tenant", "the environment is tenant-connected");
  }
  const seed = manifest.seed;
  if (seed === undefined) {
    throw new SeedRefused("no_seed", "the manifest has no seed");
  }

  // The subject written is what the stand-in issues as `sub`, from the same function.
  let subjects: string[];
  try {
    subjects = seed.identities.length === 0 ? [] : standInIdentities(manifest).map((identity) => identity.sub);
  } catch (error) {
    if (!(error instanceof StandInRefused)) throw error;
    throw new SeedRefused("seeded_identity_invalid", `a seeded identity cannot be signed in as (${error.reason})`);
  }

  const identities: SeedEnsured[] = [];
  for (const [index, entry] of seed.identities.entries()) {
    const id = subjects[index] as string;
    identities.push({ id, change: await port.ensureIdentity({ id, purpose: entry.purpose, grants: [...entry.grants] }) });
  }

  const clients: SeedEnsured[] = [];
  for (const entry of seed.clients) {
    clients.push({
      id: entry.id,
      change: await port.ensureClient({ id: entry.id, purpose: entry.purpose, grants: [...entry.grants] }),
    });
  }

  const keptIdentities = new Set(subjects);
  const removedIdentities: string[] = [];
  for (const sub of await port.listSeededIdentities()) {
    if (!keptIdentities.has(sub)) {
      await port.removeIdentity(sub);
      removedIdentities.push(sub);
    }
  }

  const keptClients = new Set(seed.clients.map((entry) => entry.id));
  const removedClients: string[] = [];
  for (const id of await port.listSeededClients()) {
    if (!keptClients.has(id)) {
      await port.removeClient(id);
      removedClients.push(id);
    }
  }

  return { identities, clients, removedIdentities, removedClients };
}

function sameGrants(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && [...a].sort().every((grant, index) => grant === [...b].sort()[index]);
}

/** A `SeedPort` held in memory, for tests of the runner and of an adopter's seed wiring. */
export class InMemorySeedPort implements SeedPort {
  readonly identities = new Map<string, SeedRecord>();
  readonly clients = new Map<string, SeedRecord>();

  listSeededIdentities(): Promise<readonly string[]> {
    return Promise.resolve([...this.identities.keys()]);
  }

  listSeededClients(): Promise<readonly string[]> {
    return Promise.resolve([...this.clients.keys()]);
  }

  ensureIdentity(record: SeedRecord): Promise<SeedChange> {
    return Promise.resolve(ensureIn(this.identities, record));
  }

  ensureClient(record: SeedRecord): Promise<SeedChange> {
    return Promise.resolve(ensureIn(this.clients, record));
  }

  removeIdentity(sub: string): Promise<void> {
    this.identities.delete(sub);
    return Promise.resolve();
  }

  removeClient(id: string): Promise<void> {
    this.clients.delete(id);
    return Promise.resolve();
  }
}

function ensureIn(store: Map<string, SeedRecord>, record: SeedRecord): SeedChange {
  const held = store.get(record.id);
  store.set(record.id, { id: record.id, purpose: record.purpose, grants: [...record.grants] });
  if (held === undefined) {
    return "created";
  }
  return held.purpose === record.purpose && sameGrants(held.grants, record.grants) ? "unchanged" : "updated";
}
