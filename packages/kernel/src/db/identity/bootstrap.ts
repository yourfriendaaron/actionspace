/**
 * The bootstrap reconciler: role and scope definitions live in code and are
 * upserted by natural key on every run (`DATA-04`).
 *
 * - It never deletes: a removed role may still be held, and stripping access
 *   is an audited grant operation, not a deploy side effect.
 * - Each role's scopes are the composition's (`identity/policy.ts`): the
 *   list the role names, or every scope of its app when it names none, so a
 *   new scope joins such a role on the next run. The report's
 *   `scopesAdded`/`scopesRemoved` keep a widening from passing unwritten.
 * - Higher-consequence scopes stay separate scopes (`JWT-15`), and a role
 *   that leaves them out is a narrower tier. The agent threat is answered on
 *   the client axis (`isAgentClient`), not by a role tier.
 */

import { ulid } from "../../id/ulid.js";
import { kernelIdentity } from "../../identity/policy.js";
import { primaryResources, resourceByName } from "../../identity/resources.js";
import type { GrantStore, RoleRow } from "./grants.js";

/** One role's definition, in code, as `DATA-04`'s "definitions live in code" requires. */
export interface RoleDefinition {
  app: string;
  audience: string;
  /** `<app>.<tier>`. Tiers live in role names, never in scopes (`JWT-11`). */
  name: string;
  scopes: readonly string[];
}

/**
 * The apps the kernel registers, derived from the primary resources of the
 * environment manifest (`identity/resources.ts`): one row per app. A second
 * resource of an app (an agent transport at `/mcp`) resolves to that same row,
 * never a row of its own. Every entry is an ordinary app; an agent connector is
 * registered by its own audited path (`identity/connector.ts`), never here.
 */
export function appDefinitions(): { name: string; audience: string; isAgentClient: boolean }[] {
  return primaryResources().map((resource) => ({
    name: resource.name,
    audience: resource.audience,
    isAgentClient: false,
  }));
}

/**
 * The role definitions, each with its app's audience in this environment. An
 * app the manifest does not list is an invariant violation: the manifest and
 * the code's roles name the same apps.
 */
export function roleDefinitions(): readonly RoleDefinition[] {
  return kernelIdentity().roles.map((role) => {
    const resource = resourceByName(role.app);
    if (resource === undefined) throw new Error(`the environment manifest lists no app named ${role.app}`);
    return { app: role.app, audience: resource.audience, name: role.name, scopes: role.scopes };
  });
}

export interface ReconcileReport {
  apps: { name: string; id: string; created: boolean }[];
  roles: {
    app: string;
    name: string;
    id: string;
    action: "created" | "updated" | "unchanged";
    /** Delta against the stored role; empty for a created or unchanged role. */
    scopesAdded: string[];
    scopesRemoved: string[];
  }[];
  /** True when no stored VALUE changed; a second run reports `true`. */
  noop: boolean;
  runAt: string;
}

function scopeDelta(a: readonly string[], b: readonly string[]): string[] {
  const held = new Set(a);
  return b.filter((scope) => !held.has(scope)).sort();
}

function sameScopes(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const left = [...a].sort();
  const right = [...b].sort();
  return left.every((value, index) => value === right[index]);
}

/**
 * Reconcile the definitions into the database. Value-idempotent: a re-run
 * issues the same UPDATEs and reports `noop: true`.
 */
export async function reconcileRoles(
  store: GrantStore,
  options: { definitions?: readonly RoleDefinition[]; now?: Date } = {},
): Promise<ReconcileReport> {
  const definitions = options.definitions ?? roleDefinitions();
  const now = options.now ?? new Date();
  const apps: ReconcileReport["apps"] = [];
  const reportedApps = new Set<string>();
  let audienceMoved = false;
  const roles: ReconcileReport["roles"] = [];

  const known = new Map<string, RoleRow>();
  for (const existing of await store.listRoles()) {
    known.set(`${existing.appName}/${existing.name}`, existing);
  }

  for (const definition of definitions) {
    const existingApp = await store.findAppByName(definition.app);
    if (existingApp !== undefined && existingApp.audience !== definition.audience) audienceMoved = true;
    const app = await store.upsertApp({
      // A bare ULID: the identifier prefixes name subjects, principals, tokens
      // and envelopes. The agent connector is the exception — not created here,
      // its id is `svc_`-prefixed because its client id must equal its service
      // principal id (`protocol/authorize.ts`).
      id: existingApp?.id ?? ulid(now.getTime()),
      name: definition.app,
      audience: definition.audience,
      redirectUris: existingApp?.redirectUris ?? [],
      // Preserved, not asserted: definitions carry no opinion on this flag, and
      // a literal `false` would demote the agent connector on every run.
      isAgentClient: existingApp?.isAgentClient ?? false,
    });
    if (!reportedApps.has(app.name)) {
      reportedApps.add(app.name);
      apps.push({ name: app.name, id: app.id, created: existingApp === undefined });
    }

    const key = `${definition.app}/${definition.name}`;
    const existingRole = known.get(key);
    const id = existingRole?.id ?? ulid(now.getTime());
    await store.upsertRole({
      id,
      appId: app.id,
      name: definition.name,
      defaultScopes: definition.scopes,
    });
    roles.push({
      app: definition.app,
      name: definition.name,
      id,
      action:
        existingRole === undefined
          ? "created"
          : sameScopes(existingRole.defaultScopes, definition.scopes)
            ? "unchanged"
            : "updated",
      scopesAdded:
        existingRole === undefined ? [] : scopeDelta(existingRole.defaultScopes, definition.scopes),
      scopesRemoved:
        existingRole === undefined ? [] : scopeDelta(definition.scopes, existingRole.defaultScopes),
    });
  }

  return {
    apps,
    roles,
    noop: !audienceMoved && apps.every((app) => !app.created) && roles.every((role) => role.action === "unchanged"),
    runAt: now.toISOString(),
  };
}
