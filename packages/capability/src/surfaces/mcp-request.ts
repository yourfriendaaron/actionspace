/**
 * What one HTTP request verified, carried to the tool handler on the SDK's
 * per-message `authInfo`. Keyed on the object, so nothing a caller writes can
 * name a context (`JWT-06`).
 */

import type { AuthzContext } from "../context.js";

export interface McpRequestScope {
  /** Verified for this request, never the one the session opened with. */
  ctx: AuthzContext;
  correlation_id: string;
}

const scopes = new WeakMap<object, McpRequestScope>();

export function bindRequestScope(authInfo: object, scope: McpRequestScope): void {
  scopes.set(authInfo, scope);
}

export function requestScopeOf(authInfo: unknown): McpRequestScope | undefined {
  return typeof authInfo === "object" && authInfo !== null ? scopes.get(authInfo) : undefined;
}
