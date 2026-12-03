/**
 * Single sign-out's chain, transport-free: the
 * apps a sign-out passes through and which comes next. The apps are the
 * registered ordinary web clients other than the kernel, by name, each at the
 * origin of its first registered redirect URI. `after` only ever advances
 * along that list, so a chain ends; a value naming no app in it ends the
 * chain at once. Every origin here comes from a registration, never a request.
 */

import type { ClientRow, ClientStore } from "../db/identity/protocol.js";

/** The kernel's own row; its session is the one the kernel ends itself. */
const KERNEL_APP = "kernel";

/** No app name is longer (`kernel.app.name`). */
const MAX_APP_NAME = 64;

/** An app a sign-out passes through. */
export interface SignOutChainApp {
  /** `kernel.app.name`, carried as `after` along the chain. */
  name: string;
  /** The app's origin, from its first registered redirect URI. */
  origin: string;
}

function chainAppOf(client: ClientRow): SignOutChainApp | undefined {
  if (client.name === KERNEL_APP || client.isAgentClient) return undefined;
  const first = client.redirectUris[0];
  if (first === undefined) return undefined;
  try {
    return { name: client.name, origin: new URL(first).origin };
  // A registered list holds absolute URLs; a row that does not takes no part in sign-out
  } catch {
    return undefined;
  }
}

/** The registered apps sign-out passes through, in their fixed order. */
export async function signOutChain(clients: Pick<ClientStore, "listWebClients">): Promise<SignOutChainApp[]> {
  const apps: SignOutChainApp[] = [];
  for (const client of await clients.listWebClients()) {
    const app = chainAppOf(client);
    if (app !== undefined) apps.push(app);
  }
  return apps;
}

/** The next app after `after`: the first when `after` is absent, none past the last or for a name not in the chain. */
export function nextInChain<T extends { name: string }>(apps: readonly T[], after: string | undefined): T | undefined {
  if (after === undefined) return apps[0];
  const index = apps.findIndex((app) => app.name === after);
  return index === -1 ? undefined : apps[index + 1];
}

/** A request's `after`, bounded; anything else is absent. */
export function afterOf(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" && value.length <= MAX_APP_NAME ? value : undefined;
}
