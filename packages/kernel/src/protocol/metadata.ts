/**
 * The kernel's OAuth 2.0 authorization-server metadata (RFC 8414), the document
 * an agent client reads after a resource's protected-resource metadata names
 * the kernel (`MCP-17`). Static and public: it is built from the issuer alone
 * and states only what this server does for its pre-registered clients.
 *
 * - `issuer` is `KERNEL_ISSUER` byte for byte: the value every minted token's
 *   `iss` carries and every resource's `authorization_servers` entry names.
 * - `code` with PKCE `S256` only (`JWT-16`); `plain` is never advertised.
 * - `authorization_code` and `refresh_token` are the grants an agent client
 *   uses; `urn:ietf:params:oauth:grant-type:device_code` is the grant a display
 *   enrolls with (RFC 8628). `client_credentials` and token exchange are
 *   service paths behind their own principals and are not advertised to a
 *   client discovering here.
 * - `device_authorization_endpoint`: the unauthenticated route a screen opens
 *   for its one-time code pair (`protocol/device.ts`).
 * - `client_secret_basic` and `client_secret_post`: `/token` reads the secret
 *   from the `Authorization: Basic` header or the form body (never both) and
 *   verifies it against the registered hash (`protocol/client-auth.ts`);
 *   the pre-registered agent client is confidential. `none` is not advertised.
 * - `revocation_endpoint` (RFC 7009, RFC 8414 §2): `/revoke` authenticates a
 *   client exactly as `/token` does, so its methods are the token endpoint's.
 * - No `registration_endpoint`: client registration is closed (`MCP-21`,
 *   `ADR-0014`); clients are registered by the audited `register_web_client`.
 * - `authorization_response_iss_parameter_supported`: always, since every
 *   authorization response carries `iss` (RFC 9207 §2.3, `protocol/authorize.ts`).
 * - With origins allowlisted (`protocol/client-metadata.ts`):
 *   `client_id_metadata_document_supported`, and `none` and `private_key_jwt`
 *   among the authentication methods, the two a metadata client may name.
 *   With none, neither appears and the document is as it is for
 *   pre-registered clients alone.
 * - With a trusted identity-assertion issuer (`protocol/identity-assertion.ts`):
 *   `urn:ietf:params:oauth:grant-type:jwt-bearer` among the grants, which a
 *   metadata client whose entry opts in presents. With none, it is absent.
 */

import { clientMetadataEnabled } from "./client-metadata.js";
import type { ClientMetadataConfig } from "./client-metadata.js";
import { JWT_BEARER_GRANT } from "./identity-assertion.js";

export const AUTHORIZATION_SERVER_METADATA_PATH = "/.well-known/oauth-authorization-server";

export interface AuthorizationServerMetadata {
  readonly issuer: string;
  readonly authorization_endpoint: string;
  readonly token_endpoint: string;
  readonly device_authorization_endpoint: string;
  readonly jwks_uri: string;
  readonly response_types_supported: readonly string[];
  readonly grant_types_supported: readonly string[];
  readonly code_challenge_methods_supported: readonly string[];
  readonly token_endpoint_auth_methods_supported: readonly string[];
  readonly revocation_endpoint: string;
  readonly revocation_endpoint_auth_methods_supported: readonly string[];
  readonly authorization_response_iss_parameter_supported: true;
  readonly client_id_metadata_document_supported?: true;
}

/** `issuer` has no trailing slash (`kernelIssuer()` refuses one), so paths append. */
export function authorizationServerMetadata(
  issuer: string,
  clientMetadata?: ClientMetadataConfig,
  options: { identityAssertion?: boolean } = {},
): AuthorizationServerMetadata {
  const byDocument = clientMetadataEnabled(clientMetadata);
  const authMethods = byDocument
    ? ["client_secret_basic", "client_secret_post", "none", "private_key_jwt"]
    : ["client_secret_basic", "client_secret_post"];
  return {
    issuer,
    authorization_endpoint: `${issuer}/authorize`,
    token_endpoint: `${issuer}/token`,
    device_authorization_endpoint: `${issuer}/device_authorization`,
    jwks_uri: `${issuer}/jwks.json`,
    response_types_supported: ["code"],
    grant_types_supported: [
      "authorization_code",
      "refresh_token",
      "urn:ietf:params:oauth:grant-type:device_code",
      ...(options.identityAssertion === true ? [JWT_BEARER_GRANT] : []),
    ],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: authMethods,
    revocation_endpoint: `${issuer}/revoke`,
    revocation_endpoint_auth_methods_supported: authMethods,
    authorization_response_iss_parameter_supported: true,
    ...(byDocument ? { client_id_metadata_document_supported: true as const } : {}),
  };
}
