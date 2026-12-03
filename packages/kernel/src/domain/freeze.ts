/**
 * The kill switch's domain (`AUTHZ-08`, runsheet stage 5): throwing a freeze
 * on a named capability, releasing it, listing the freezes in force, and an
 * app's whole freeze answer.
 *
 * - A freeze names a capability some app registers. The switch is keyed on the
 *   bare capability name the pipeline reads at step 3, so a name nothing
 *   registers would be a freeze nobody is refused by, and it is refused here.
 *   The kernel's own capabilities come from its registry; each app's are its
 *   app definition's `capabilities`, which the composition keeps to the app's
 *   own registry.
 * - The switch's own capabilities cannot be frozen
 *   (`UNFREEZABLE_CAPABILITIES`): each is one the switch needs in order to be
 *   thrown, read or released.
 * - A release names the freeze by its capability and the instant it was
 *   thrown, so it never lifts a freeze thrown after the one the caller saw.
 *   It needs no catalogue entry: a freeze on a name no app registers any more
 *   is still released.
 * - The listing is every freeze in force, each with the app that registers
 *   its name where one does, and every capability a freeze can still be
 *   thrown on: registered, not protected and not already frozen.
 */

import { Conflict, NotFound } from "@yourfriendaaron/capability";
import type { FreezeListing, FreezeReleases, FreezeStates, FreezeThrows } from "../db/runtime/freeze.js";
import type { KnownCapability } from "../identity/app-definition.js";
import { kernelIdentity } from "../identity/policy.js";

export type { FreezeListing, FreezeRecord, FreezeReleases, FreezeStates, FreezeThrows } from "../db/runtime/freeze.js";

/** Re-exported so capabilities reach persistence through the domain (`ARCH-01`). */
export { createFreezeListing, createFreezeReleases, createFreezeStates, createFreezeThrows } from "../db/runtime/freeze.js";

export type { KnownCapability } from "../identity/app-definition.js";

/** An app whose capabilities the switch can name: `kernel`, or an app definition's name. */
export type FreezeApp = string;

/**
 * The capabilities whose freeze would disable the switch itself, so none can
 * be frozen:
 * - `freeze_capability`: frozen, the switch could stop nothing further.
 * - `unfreeze_capability`: frozen, a freeze could be released only by SQL.
 * - `check_capability_frozen` and `read_freeze_state`: frozen, every app's
 *   read of the switch is refused, so each app fails its destructive and
 *   restricted capabilities closed inside the staleness bound and never
 *   learns of a later freeze.
 * - `list_frozen_capabilities`: frozen, the kill-switch page cannot show the
 *   freezes in force, and a release has to name one.
 * - `suspend_service_principal` and `suspend_agent_clients`: frozen, the
 *   switch could not stop an agent client (`IDN-11`).
 * - `list_service_principals`: frozen, the kill-switch page cannot show the
 *   agent clients it suspends one at a time.
 * - `pause_all_cloud_agents`: frozen, no press could stop every cloud
 *   agent's next act at once (`IDN-13`).
 */
export const UNFREEZABLE_CAPABILITIES: readonly string[] = [
  "freeze_capability",
  "unfreeze_capability",
  "check_capability_frozen",
  "read_freeze_state",
  "list_frozen_capabilities",
  "suspend_service_principal",
  "suspend_agent_clients",
  "list_service_principals",
  "pause_all_cloud_agents",
];

/** The app that registers a capability name, or `undefined` for a name no app registers. */
export function appOfCapability(name: string, kernelNames: ReadonlySet<string>): FreezeApp | undefined {
  if (kernelNames.has(name)) return "kernel";
  return kernelIdentity().apps.find((app) => (app.capabilities ?? []).some((capability) => capability.name === name))?.name;
}

/**
 * An app's whole freeze answer: each capability its definition registers,
 * frozen or not. Only those names, so the answer tells the app nothing about
 * another app's catalogue; a name it leaves out the app reads on its own.
 * `undefined` (an unbound service) and an app that lists no capabilities
 * answer for nothing.
 */
export async function readAppFreezeState(reads: FreezeStates, app: string | undefined): Promise<Record<string, boolean>> {
  const names = [
    ...new Set(
      (kernelIdentity().apps.find((entry) => entry.name === app)?.capabilities ?? []).map((capability) => capability.name),
    ),
  ];
  const frozen = await reads.frozenAmong(names);
  return Object.fromEntries(names.map((name) => [name, frozen.has(name)]));
}

export interface FreezeOutcome {
  outcome: "frozen" | "already_frozen";
  capability: string;
  app: FreezeApp;
  frozenAt: string;
}

export async function freezeCapability(
  writes: FreezeThrows,
  input: { capability: string; kernelNames: ReadonlySet<string> },
): Promise<FreezeOutcome> {
  const app = appOfCapability(input.capability, input.kernelNames);
  if (app === undefined) throw new NotFound("kernel.capability", input.capability);
  if (UNFREEZABLE_CAPABILITIES.includes(input.capability)) {
    throw new Conflict(
      "kernel.freeze_protected",
      "the kill switch's own capabilities (its freeze, its release, its reads, its agent suspends and its agent listing) cannot be frozen",
    );
  }
  const record = await writes.insertFreeze(input.capability);
  return {
    outcome: record.created ? "frozen" : "already_frozen",
    capability: record.name,
    app,
    frozenAt: record.frozenAt,
  };
}

export async function unfreezeCapability(
  writes: FreezeReleases,
  input: { capability: string; frozenAt: string },
): Promise<{ capability: string; frozenAt: string }> {
  const inForce = await writes.findFreeze(input.capability);
  if (inForce === undefined) throw new NotFound("kernel.capability_freeze", input.capability);
  const named = new Date(input.frozenAt).toISOString();
  if (inForce.frozenAt !== named || !(await writes.deleteFreeze(input.capability, named))) {
    throw new Conflict(
      "kernel.freeze_changed",
      "the freeze in force on this capability is not the one named; read its frozen_at again before releasing it",
    );
  }
  return { capability: inForce.name, frozenAt: inForce.frozenAt };
}

/** One freeze in force, with what registers its name where an app does. */
export interface ListedFreeze {
  capability: string;
  frozenAt: string;
  /** Absent for a name no app registers: a retired capability, or a row written by SQL. */
  known?: { app: FreezeApp; title: string; action: string };
}

/** One capability a freeze can be thrown on. */
export interface FreezableCapability {
  capability: string;
  app: FreezeApp;
  title: string;
  action: string;
}

export interface FreezeList {
  /** Newest first. */
  frozen: ListedFreeze[];
  /** Each app's in the order the composition lists them, then the kernel's, each by name. */
  freezable: FreezableCapability[];
}

export async function listFreezes(
  reads: FreezeListing,
  input: { kernel: readonly KnownCapability[] },
): Promise<FreezeList> {
  const known = new Map<string, { app: FreezeApp; title: string; action: string }>();
  const apps = kernelIdentity().apps;
  for (const app of apps) {
    for (const capability of app.capabilities ?? []) {
      if (!known.has(capability.name)) known.set(capability.name, { app: app.name, title: capability.title, action: capability.action });
    }
  }
  // The kernel's registry is the live one, so it wins a name both lists hold.
  for (const capability of input.kernel) known.set(capability.name, { app: "kernel", title: capability.title, action: capability.action });

  const order = (app: FreezeApp): number => (app === "kernel" ? apps.length : apps.findIndex((entry) => entry.name === app));

  const records = await reads.listFreezes();
  const inForce = new Set(records.map((record) => record.name));
  const frozen = records.map((record) => {
    const entry = known.get(record.name);
    return { capability: record.name, frozenAt: record.frozenAt, ...(entry === undefined ? {} : { known: entry }) };
  });
  const freezable = [...known.entries()]
    .filter(([name]) => !UNFREEZABLE_CAPABILITIES.includes(name) && !inForce.has(name))
    .map(([name, entry]) => ({ capability: name, ...entry }))
    .sort((a, b) => (a.app === b.app ? (a.capability < b.capability ? -1 : 1) : order(a.app) - order(b.app)));
  return { frozen, freezable };
}
