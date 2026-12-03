/**
 * The closed list of resources a kernel-minted token can be for, and each one's
 * audience (`JWT-16`), read from the environment manifest the composition
 * passes (`WF-21`, `identity/policy.ts`): no source file holds an environment's
 * audiences. A resource is an exact `(name, audience)` pair: `name` is the app
 * whose grants bound the token (grants are keyed by app name), and `audience`
 * is the `aud` the token carries and the `resource` a client names. An audience
 * the manifest does not list is `invalid_target`, and nothing resolves by
 * audience against the database: `kernel.app` holds clients and resources, and
 * a client may share a resource's audience.
 *
 * An app has one primary resource, its `base_url` in the manifest, which is the
 * audience on its `kernel.app` row and what bootstrap derives its app
 * vocabulary from. A further entry of the manifest's `resources` is a second
 * resource of the app whose `base_url` it extends by a path, such as an app's
 * agent transport at `/mcp`: a distinct audience, so a token minted for the
 * agent surface is refused by the app's REST and page surfaces and a token
 * minted for those is refused at `/mcp`; only an approved connector is minted
 * it (`protocol/resource.ts`). Both resolve to the app's one row and one grant
 * set, so permissions are the same; only where the token is accepted differs.
 */

import type { EnvironmentManifest } from "@yourfriendaaron/capability";
import { KERNEL_CONFIG_ERROR, KernelConfigError, kernelIdentity } from "./policy.js";

export interface ResourceDefinition {
  /** The app whose `kernel.app` row and grants this resource resolves to. */
  name: string;
  /** The exact `aud` and RFC 8707 `resource` value. */
  audience: string;
  /** True for the app's own row audience; exactly one per app. */
  primary: boolean;
}

/**
 * The manifest's resources as exact pairs, in the manifest's order. A manifest
 * the list cannot be read from is refused at its field, never repaired: an
 * app with no listed resource, or a resource that is neither an app's
 * `base_url` nor a path under one.
 */
export function resourcesOf(manifest: Readonly<EnvironmentManifest>): readonly ResourceDefinition[] {
  const refuse = (field: string, why: string): never => {
    throw new KernelConfigError(`${KERNEL_CONFIG_ERROR}: the environment manifest is refused: ${field} ${why}`);
  };
  manifest.apps.forEach((app, index) => {
    if (!manifest.resources.includes(app.base_url)) {
      refuse(`apps[${String(index)}].base_url`, "is not one of the listed resources");
    }
  });
  return manifest.resources.map((audience, index) => {
    const primary = manifest.apps.find((app) => app.base_url === audience);
    if (primary !== undefined) return { name: primary.name, audience, primary: true };
    const owner = manifest.apps.find((app) => audience.startsWith(`${app.base_url}/`));
    if (owner === undefined) return refuse(`resources[${String(index)}]`, "is neither an app's base_url nor a path under one");
    return { name: owner.name, audience, primary: false };
  });
}

const derived = new WeakMap<object, readonly ResourceDefinition[]>();

/** The closed list for the environment this process runs under. */
export function resourceDefinitions(): readonly ResourceDefinition[] {
  const manifest = kernelIdentity().manifest();
  let list = derived.get(manifest);
  if (list === undefined) {
    list = Object.freeze(resourcesOf(manifest));
    derived.set(manifest, list);
  }
  return list;
}

/**
 * A resource URI in its RFC 3986 §6.2.3 normal form: an http(s) URI's empty
 * path is `/`, its scheme and host are lower case and its default port is
 * dropped, so `https://app.example` and `https://app.example/` are one
 * resource. Any other path stays as written (`/mcp` is not `/mcp/`), and a
 * value that is not an http(s) URI is compared as written.
 */
function normalResource(uri: string): string {
  try {
    const url = new URL(uri);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : uri;
  } catch {
    return uri;
  }
}

/** Whether two `resource` or audience values name the same resource (`normalResource`). */
export function sameResource(a: string, b: string): boolean {
  return a === b || normalResource(a) === normalResource(b);
}

/**
 * Whether a token request's `resource` names the resource a code or refresh
 * family is bound to: the same URI, or a URI beneath it on the same origin
 * that is no listed audience of its own. An MCP client authorizes with the
 * resource its server's metadata names, often the app's base URL, and may
 * name its server URL (`/mcp`) at refresh; both are this app. The token is
 * still minted for the bound resource, never the form the request spelled.
 */
export function namesBoundResource(requested: string, bound: string): boolean {
  if (sameResource(requested, bound)) return true;
  let asked: URL;
  let held: URL;
  try {
    asked = new URL(requested);
    held = new URL(bound);
  } catch {
    return false;
  }
  if (!/^https?:$/.test(asked.protocol) || asked.origin !== held.origin || asked.search !== "" || asked.hash !== "") return false;
  const base = held.pathname.endsWith("/") ? held.pathname : `${held.pathname}/`;
  if (!asked.pathname.startsWith(base)) return false;
  // A listed audience is its own token, never this one spelled longer.
  return resourceForAudience(requested) === undefined;
}

/**
 * The resource a `resource` value names, or none: a listed audience that is
 * the same URI. A token is minted for the listed audience, never the form the
 * request spelled.
 */
export function resourceForAudience(audience: string): ResourceDefinition | undefined {
  return resourceDefinitions().find((resource) => sameResource(resource.audience, audience));
}

/** The app's primary resource: the audience its `kernel.app` row carries. */
export function resourceByName(name: string): ResourceDefinition | undefined {
  return resourceDefinitions().find((resource) => resource.name === name && resource.primary);
}

/** The exact pair, or none: how a non-primary resource is named in code. */
export function resourceByPair(name: string, audience: string): ResourceDefinition | undefined {
  return resourceDefinitions().find(
    (resource) => resource.name === name && resource.audience === audience,
  );
}

/** The primary resources only: one per app, the rows bootstrap reconciles. */
export function primaryResources(): readonly ResourceDefinition[] {
  return resourceDefinitions().filter((resource) => resource.primary);
}
