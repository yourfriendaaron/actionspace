/**
 * The Microsoft Entra ID adapter for the account-standing seam
 * (`identity/account-standing.ts`): whether a person the Entra verifier keyed
 * (`adapters/entra/verify.ts`) still has an enabled account, read from
 * Microsoft Graph as the platform's own service identity (`CONN-12`): an
 * application token, no user, no consent.
 *
 * - Call: `GET /v1.0/users/{oid}?$select=accountEnabled`; Graph returns
 *   `accountEnabled` only when it is selected.
 * - Answer: `true` is `enabled`, `false` is `disabled`, `404` is `absent` (a
 *   deleted account, soft-deleted included, is no user at `/users`).
 * - Anything else (a `401` or `403` from a missing `User.Read.All`, `429`,
 *   `5xx`, no answer) throws `AccountDirectoryUnavailable`: a misconfigured
 *   permission never reads as every person disabled.
 * - Subject: `<tid>:<oid>` or a bare `oid`, as the verifier's `stableSubject`
 *   keys it. A tenant the adapter was not given throws, never `absent`.
 *
 * The name lookup the identity-assertion grant asks for a person with no name
 * (`AccountDirectory.displayNameOf`):
 *
 * - Call: `GET /v1.0/users/{oid}?$select=displayName`, under the standing
 *   read's attempt deadline and budget.
 * - Answer: the trimmed `displayName`; blank, absent or a `404` is `undefined`.
 *   Anything else throws `AccountDirectoryUnavailable`.
 *
 * The address lookup the identity-assertion grant asks on a primary-email
 * miss (`AccountDirectory.ownersOfAddress`), in each tenant given:
 *
 * - Call: `GET /v1.0/users?$filter=proxyAddresses/any(x:x eq 'smtp:<address>')
 *   &$select=id,accountEnabled,proxyAddresses,userPrincipalName&$top=2`, with no
 *   `ConsistencyLevel` header, so the answer is the directory's own, not an
 *   index that lags: an alias removed stops matching at once.
 * - Graph compares the address ignoring case, the `smtp:`/`SMTP:` prefix
 *   included, so a primary matches too. Each user it returns must also hold
 *   the address as an `smtp:` entry, compared ignoring case here; a user
 *   matched any other way (`sip:`, `x500:`) is dropped.
 * - Each owner's `signInAddress` is its `userPrincipalName`, the address an
 *   Entra ID token's `preferred_username` carries and the verifier stores;
 *   a guest's (`GUEST_UPN_MARKER`) is left out, as the verifier refuses it.
 * - One attempt under its own deadline, no retry: the grant answers inside
 *   the assistant's token budget.
 * - A `nextLink`, a status other than `200`, or a body without `value` throws.
 *
 * The service identity needs the Graph application permission
 * `User.Read.All`, granted by a tenant administrator
 * (`guides/platform-adapters.md` "Identity provider").
 *
 * SECRET: the Graph token is never logged nor put in an error; neither is the
 * response body (`SEC-05`).
 */

import { OutboundCallFailed, fetchWithDeadline } from "@yourfriendaaron/capability";
import type { Logger } from "@yourfriendaaron/capability";
import { cachedPostgresToken, fetchPostgresToken } from "../azure-managed-identity/credential.js";
import { AccountDirectoryUnavailable } from "../../identity/account-standing.js";
import type { AccountDirectory, AccountStanding, AddressOwner } from "../../identity/account-standing.js";
import { GUEST_UPN_MARKER } from "./verify.js";
import type { EntraStableSubject } from "./verify.js";

/** Microsoft Graph in the public cloud; a sovereign cloud passes its own. */
export const DEFAULT_GRAPH_BASE_URL = "https://graph.microsoft.com";
/** The Entra audience of a Graph application token, for a managed identity's `resource`. */
export const GRAPH_TOKEN_RESOURCE = "https://graph.microsoft.com";

/** One Graph attempt's deadline, and everything the call may take with its retry. */
export const GRAPH_ATTEMPT_TIMEOUT_MS = 2_000;
export const GRAPH_BUDGET_MS = 4_500;
/** The address lookup's one attempt: no retry, inside the identity-assertion grant's deadline. */
export const GRAPH_ADDRESS_LOOKUP_TIMEOUT_MS = 2_500;

/**
 * An address the lookup puts in a filter: one `@`, no space, double quote,
 * control character or OData delimiter. A `'` (`o'neil@`) is doubled, OData's
 * escape, so the filter carries the address as data alone.
 */
const FILTER_SAFE_ADDRESS = /^[a-z0-9!#$%&'*+/=?^_`{|}~.-]+@[a-z0-9.-]+$/;

const OBJECT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface EntraAccountDirectoryConfig {
  /** The tenant ids the verifier accepts; one, for a person keyed on `oid` alone. */
  tenants: readonly string[];
  /**
   * A Graph application token for a tenant, such as the platform's managed
   * identity's (`managedIdentityGraphToken`). Cached by the caller; asked at
   * each lookup.
   */
  graphToken: (tenantId: string, signal: AbortSignal) => Promise<string>;
  logger: Logger;
  /** Default `DEFAULT_GRAPH_BASE_URL`. */
  graphBaseUrl?: string;
  /** Default `globalThis.fetch`. */
  fetch?: typeof globalThis.fetch;
  /**
   * How the Entra verifier keys a person (`EntraVerifierConfig.stableSubject`),
   * so an address's owner names the stored subject: default
   * `tenant-and-object` (`<tid>:<oid>`); `object` is the bare `oid` and needs
   * one tenant.
   */
  stableSubject?: EntraStableSubject;
}

/** The tenant and object id a stored subject names. */
export function entraAccountKey(idpSub: string, tenants: readonly string[]): { tenantId: string; objectId: string } {
  const split = idpSub.indexOf(":");
  if (split === -1) {
    if (tenants.length !== 1) {
      throw new AccountDirectoryUnavailable("a subject keyed on oid alone needs exactly one tenant");
    }
    return { tenantId: tenants[0]!, objectId: idpSub };
  }
  return { tenantId: idpSub.slice(0, split), objectId: idpSub.slice(split + 1) };
}

export function createEntraAccountDirectory(config: EntraAccountDirectoryConfig): AccountDirectory {
  if (config.tenants.length === 0) throw new Error("createEntraAccountDirectory needs at least one tenant");
  const tenants = new Set(config.tenants.map((tenant) => tenant.toLowerCase()));
  const base = (config.graphBaseUrl ?? DEFAULT_GRAPH_BASE_URL).replace(/\/+$/, "");
  const stableSubject = config.stableSubject ?? "tenant-and-object";
  if (stableSubject === "object" && config.tenants.length !== 1) {
    throw new Error("createEntraAccountDirectory: a person keyed on oid alone needs exactly one tenant");
  }

  async function ownersIn(tenantId: string, address: string, signal: AbortSignal): Promise<AddressOwner[]> {
    const token = await config.graphToken(tenantId, signal);
    if (tokenTenant(token)?.toLowerCase() !== tenantId.toLowerCase()) {
      throw new AccountDirectoryUnavailable("the Graph token names another tenant");
    }
    const filter = `proxyAddresses/any(x:x eq 'smtp:${address.replaceAll("'", "''")}')`;
    const url = `${base}/v1.0/users?$filter=${encodeURIComponent(filter)}&$select=id,accountEnabled,proxyAddresses,userPrincipalName&$top=2`;
    let response: Response;
    try {
      response = await fetchWithDeadline(url, {
        method: "GET",
        headers: { authorization: `Bearer ${token}`, accept: "application/json" },
        deadlineMs: GRAPH_ADDRESS_LOOKUP_TIMEOUT_MS,
        budget: GRAPH_ADDRESS_LOOKUP_TIMEOUT_MS,
        maxBytes: 64 * 1024,
        logger: config.logger,
        target: "graph_address_owner",
        signal,
        ...(config.fetch === undefined ? {} : { fetch: config.fetch }),
      });
    } catch (error) {
      if (error instanceof OutboundCallFailed) {
        throw new AccountDirectoryUnavailable("Graph gave no answer", { cause: error });
      }
      throw error;
    }
    if (!response.ok) {
      config.logger.internal("connector_call_failed", {
        provider: "microsoft-graph",
        operation: "address_owner",
        status: response.status,
      });
      throw new AccountDirectoryUnavailable(`Graph answered ${String(response.status)}`);
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch (error) {
      throw new AccountDirectoryUnavailable("Graph answered a body that is not JSON", { cause: error });
    }
    const page = (body ?? {}) as { value?: unknown; "@odata.nextLink"?: unknown };
    if (!Array.isArray(page.value)) throw new AccountDirectoryUnavailable("Graph answered without value");
    if (page["@odata.nextLink"] !== undefined) throw new AccountDirectoryUnavailable("Graph answered more than one page");
    const wanted = `smtp:${address}`;
    const owners: AddressOwner[] = [];
    for (const raw of page.value as unknown[]) {
      const user = (raw ?? {}) as { id?: unknown; accountEnabled?: unknown; proxyAddresses?: unknown; userPrincipalName?: unknown };
      if (typeof user.id !== "string" || !OBJECT_ID.test(user.id) || typeof user.accountEnabled !== "boolean") {
        throw new AccountDirectoryUnavailable("Graph answered a user without id or accountEnabled");
      }
      const proxies = Array.isArray(user.proxyAddresses) ? user.proxyAddresses : [];
      if (!proxies.some((proxy) => typeof proxy === "string" && proxy.trim().toLowerCase() === wanted)) continue;
      const objectId = user.id.toLowerCase();
      const principalName = typeof user.userPrincipalName === "string" ? user.userPrincipalName.trim() : "";
      owners.push({
        // Lower case as Entra's `tid` and `oid` claims carry them, so the key is the verifier's.
        idpSub: stableSubject === "object" ? objectId : `${tenantId.toLowerCase()}:${objectId}`,
        enabled: user.accountEnabled,
        // A guest has none: the verifier refuses their sign-in (`GUEST_UPN_MARKER`), so no assertion makes them.
        ...(principalName === "" || principalName.toUpperCase().includes(GUEST_UPN_MARKER) ? {} : { signInAddress: principalName }),
      });
    }
    return owners;
  }

  const directory: AccountDirectory = {
    provider: "microsoft-graph",
    async ownersOfAddress(address, { signal }): Promise<readonly AddressOwner[]> {
      if (!FILTER_SAFE_ADDRESS.test(address)) {
        throw new AccountDirectoryUnavailable("the address is not one the directory lookup takes");
      }
      const owners: AddressOwner[] = [];
      for (const tenantId of config.tenants) {
        owners.push(...(await ownersIn(tenantId, address, signal)));
        if (owners.length > 1) break;
      }
      return owners.slice(0, 2);
    },
    async standing(idpSub, { signal }): Promise<AccountStanding> {
      const body = await userRead(idpSub, "accountEnabled", "account_standing", "graph_account_standing", signal);
      if (body === "absent") return "absent";
      const enabled = (body as { accountEnabled?: unknown } | null)?.accountEnabled;
      if (enabled === true) return "enabled";
      if (enabled === false) return "disabled";
      throw new AccountDirectoryUnavailable("Graph answered without accountEnabled");
    },
    async displayNameOf(idpSub, { signal }): Promise<string | undefined> {
      const body = await userRead(idpSub, "displayName", "display_name", "graph_display_name", signal);
      if (body === "absent") return undefined;
      const name = (body as { displayName?: unknown } | null)?.displayName;
      return typeof name === "string" && name.trim() !== "" ? name.trim() : undefined;
    },
  };

  /**
   * One person's account read with `$select`: its JSON body, or `absent` on
   * Graph's own "no such user". Anything else throws
   * `AccountDirectoryUnavailable`.
   */
  async function userRead(idpSub: string, select: string, operation: string, target: string, signal: AbortSignal): Promise<unknown> {
    const { tenantId, objectId } = entraAccountKey(idpSub, config.tenants);
    if (!tenants.has(tenantId.toLowerCase())) {
      throw new AccountDirectoryUnavailable("the subject names a tenant the directory was not given");
    }
    if (!OBJECT_ID.test(objectId)) {
      throw new AccountDirectoryUnavailable("the subject's object id is not a GUID");
    }
    const token = await config.graphToken(tenantId, signal);
    // A token for another tenant would read every person as absent there.
    if (tokenTenant(token)?.toLowerCase() !== tenantId.toLowerCase()) {
      throw new AccountDirectoryUnavailable("the Graph token names another tenant");
    }
    let response: Response;
    try {
      response = await fetchWithDeadline(`${base}/v1.0/users/${objectId}?$select=${select}`, {
        method: "GET",
        headers: { authorization: `Bearer ${token}`, accept: "application/json" },
        deadlineMs: GRAPH_ATTEMPT_TIMEOUT_MS,
        budget: GRAPH_BUDGET_MS,
        maxBytes: 64 * 1024,
        logger: config.logger,
        target,
        signal,
        ...(config.fetch === undefined ? {} : { fetch: config.fetch }),
      });
    } catch (error) {
      if (error instanceof OutboundCallFailed) {
        throw new AccountDirectoryUnavailable("Graph gave no answer", { cause: error });
      }
      throw error;
    }
    if (response.status === 404) {
      // Only Graph's own "no such user" is `absent`; any other 404 (a
      // proxy, a wrong base URL) settles nothing.
      if ((await errorCode(response)) === "Request_ResourceNotFound") return "absent";
      throw new AccountDirectoryUnavailable("Graph answered 404 without Request_ResourceNotFound");
    }
    if (!response.ok) {
      // The status, never the body (`SEC-05`).
      config.logger.internal("connector_call_failed", {
        provider: "microsoft-graph",
        operation,
        status: response.status,
      });
      throw new AccountDirectoryUnavailable(`Graph answered ${String(response.status)}`);
    }
    try {
      return await response.json();
    } catch (error) {
      throw new AccountDirectoryUnavailable("Graph answered a body that is not JSON", { cause: error });
    }
  }

  return directory;
}

/** The `error.code` of a Graph error body, or undefined when it has none. */
async function errorCode(response: Response): Promise<string | undefined> {
  const body: unknown = await response.json().catch(() => undefined);
  const code = (body as { error?: { code?: unknown } } | undefined)?.error?.code;
  return typeof code === "string" ? code : undefined;
}

/** The `tid` claim of a JWT access token, read without verifying it: Graph verifies it. */
function tokenTenant(token: string): string | undefined {
  const payload = token.split(".")[1];
  if (payload === undefined) return undefined;
  const claims: unknown = (() => {
    try {
      // eslint-disable-next-line actionspace/no-unverified-jwt -- a token this platform neither issues nor trusts, just fetched from the local identity endpoint; its tid can only refuse a lookup, never grant one, and Graph verifies the token
      return JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    } catch {
      // An unreadable payload names no tenant; the caller refuses it.
      return undefined;
    }
  })();
  const tid = (claims as { tid?: unknown } | undefined)?.tid;
  return typeof tid === "string" ? tid : undefined;
}

/**
 * The managed identity's Graph token, for a kernel on Azure Container Apps or
 * App Service (`IDENTITY_ENDPOINT`, `IDENTITY_HEADER`): one token shared by
 * every lookup and refetched before it expires. A managed identity holds
 * tokens for its own tenant only, so any other tenant throws.
 */
export function managedIdentityGraphToken(input: {
  endpoint: string;
  header: string;
  /** The managed identity's own tenant. */
  tenantId: string;
  logger: Logger;
  fetch?: typeof globalThis.fetch;
}): (tenantId: string, signal: AbortSignal) => Promise<string> {
  const token = cachedPostgresToken((signal) =>
    fetchPostgresToken(
      { endpoint: input.endpoint, header: input.header, resource: GRAPH_TOKEN_RESOURCE },
      { logger: input.logger, signal, ...(input.fetch === undefined ? {} : { fetch: input.fetch }) },
    ),
  );
  return async (tenantId) => {
    if (tenantId.toLowerCase() !== input.tenantId.toLowerCase()) {
      throw new AccountDirectoryUnavailable("the managed identity holds no Graph token for that tenant");
    }
    const issued = await token();
    // A managed identity whose home tenant is not the people's would read
    // every person as absent: its token must name the tenant asked for.
    if (tokenTenant(issued)?.toLowerCase() !== tenantId.toLowerCase()) {
      throw new AccountDirectoryUnavailable("the managed identity's Graph token names another tenant");
    }
    return issued;
  };
}
