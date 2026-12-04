/**
 * The shapes `/token` and the protocol's grant modules share: the form fields
 * a request carries, the stores and ports every grant reads, and the RFC 6749
 * §5.1 response. Kept apart from `protocol/token.ts` and `protocol/device.ts`
 * so the two grant modules depend on one another in no direction
 * (`.dependency-cruiser.js`, `no-circular`).
 */

import type { ClientSecretChecker } from "./client-secret.js";
import type { ClientMetadataAccess } from "./client-metadata.js";
import type { AssertionReplayGuard } from "./client-assertion.js";
import type { GrantStore } from "../db/identity/grants.js";
import type { KernelUserRow, KernelUserStore } from "../db/identity/users.js";
import type { SigningKeyMaterial } from "../db/identity/keys.js";
import type { DisplayStore } from "../db/identity/displays.js";
import type { AgentStore } from "../db/agents/store.js";
import type { MandateStore } from "../db/agents/mandates.js";
import type { AccountGate, AddressOwner } from "../identity/account-standing.js";
import type { JWTVerifyGetKey } from "jose";
import type { IdentityAssertionStore } from "../db/identity/identity-assertions.js";
import type {
  AuthorizationCodeStore,
  ClientStore,
  ConsentStore,
  RefreshTokenStore,
  ServicePrincipalStore,
} from "../db/identity/protocol.js";

export interface TokenRequest {
  grantType: string | undefined;
  clientId: string | undefined;
  clientSecret: string | undefined;
  code: string | undefined;
  codeVerifier: string | undefined;
  redirectUri: string | undefined;
  refreshToken: string | undefined;
  /** RFC 8628 §3.4's device-code grant. */
  deviceCode?: string | undefined;
  scope: string | undefined;
  resource: string | undefined;
  subjectToken: string | undefined;
  subjectTokenType: string | undefined;
  /**
   * Consent-founded exchange: the kernel subject of the person to act for; the
   * person's stored consent for the client is the proof (`IDN-04`, ADR-0023).
   */
  actSub: string | undefined;
  /**
   * A cloud agent's envelope exchange (as-fsy.4, as-8wp.5, `IDN-14`): the
   * envelope and the record it names are the proof, with the agent's own client
   * credentials: `request_id` on request, `mandate_id` mandated, neither in own account.
   */
  requestId?: string | undefined;
  mandateId?: string | undefined;
  envelopeId?: string | undefined;
  /** RFC 7523 §2.2, for a metadata client whose document names `private_key_jwt`. */
  clientAssertion?: string | undefined;
  clientAssertionType?: string | undefined;
  /** RFC 7523 §2.1's `assertion`: an identity assertion (`protocol/identity-assertion.ts`). */
  assertion?: string | undefined;
  /** The request's correlation id, set by the surface for the fetch's audit row; never a form field. */
  correlationId?: string | undefined;
}

/** Injected, so this layer never fetches a JWKS. */
export interface SubjectTokenClaims {
  sub: string;
  principalType: "user" | "service" | "agent";
  actSub?: string;
  /** A cloud agent's envelope, copied into the derived token (as-fsy.4). */
  envelopeId?: string;
  /** The token's `iat`, so a token issued at or before the person's session cut-off founds nothing. */
  issuedAt?: Date;
}

export type SubjectTokenVerifier = (token: string) => Promise<SubjectTokenClaims>;

export interface TokenDeps {
  clients: ClientStore;
  servicePrincipals: ServicePrincipalStore;
  codes: AuthorizationCodeStore;
  refreshTokens: RefreshTokenStore;
  /** The display session's own codes and refresh family (RFC 8628); absent, no display grant runs. */
  displays?: DisplayStore;
  consents: ConsentStore;
  grants: GrantStore;
  users: KernelUserStore;
  /**
   * The person's account standing at the identity provider, asked at every
   * mint that names a person (`requireLivePerson`); absent, a known person
   * mints without it.
   */
  accounts?: AccountGate;
  activeSigningKey: (now: Date) => Promise<SigningKeyMaterial>;
  /** Every secret compare goes through it: the failed-attempt limit runs first. */
  clientSecrets: ClientSecretChecker;
  verifySubjectToken?: SubjectTokenVerifier;
  /** The cloud-agent tables; absent, every agent client and agent subject token is refused (as-fsy). */
  agents?: AgentStore;
  /** The mandates a mandated envelope stands on; absent, every mandated exchange is refused (as-8wp.5). */
  mandates?: Pick<MandateStore, "find" | "successorOf">;
  now?: () => Date;
  issuer?: string;
  /** Present when the composition accepts clients by metadata document. */
  clientMetadata?: ClientMetadataAccess;
  /** Process-wide; `private_key_jwt` assertions seen. Defaults to the module's own. */
  assertionReplay?: AssertionReplayGuard;
  /**
   * The identity-assertion grant (`protocol/identity-assertion.ts`): present
   * only when the composition names a trusted issuer; absent, the grant is
   * one the kernel does not support.
   */
  identityAssertion?: IdentityAssertionAccess;
}

/** The trusted issuer, its keys and the grant's store. */
export interface IdentityAssertionAccess {
  /** The one issuer whose assertions are accepted, compared as an exact string. */
  issuer: string;
  /** The issuer's verification key for an assertion's header, from its discovered key set alone. */
  keyFor: JWTVerifyGetKey;
  store: IdentityAssertionStore;
  /** Present when the composition names alias domains (`IdentityAssertionConfig.aliasDomains`). */
  aliases?: IdentityAssertionAliases;
  /**
   * A first sign-in by assertion: the person's kernel user created for the
   * directory's account, never updated when one is there, the invites held
   * for its address redeemed and its automatic grants applied, in one
   * transaction (`AUTHZ-14`). Absent, a directory
   * account with no kernel user is refused.
   */
  firstSignIn?: (owner: { idpSub: string; email: string; now: Date; correlationId?: string | undefined }) => Promise<KernelUserRow>;
  /**
   * Stores the name the provider's directory holds for a person the kernel
   * holds none for (`AccountDirectory.displayNameOf`), once the exchange is
   * accepted. Never refuses: a directory that does not answer leaves the
   * name for a later exchange. Absent, no name is looked up.
   */
  nameUnnamed?: (person: KernelUserRow) => Promise<void>;
}

/** The directory lookup an address no stored one matches goes to. */
export interface IdentityAssertionAliases {
  /** Lower case, no `@`. */
  domains: ReadonlySet<string>;
  ownersOfAddress: (address: string, options: { signal: AbortSignal }) => Promise<readonly AddressOwner[]>;
  /** Default `ALIAS_LOOKUP_DEADLINE_MS`. */
  deadlineMs?: number;
}

export interface TokenResponse {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  scope: string;
  refresh_token?: string;
  issued_token_type?: string;
  /** An identifier, not a secret (`JWT-08`). */
  jti: string;
  /**
   * A person's code and refresh answers only: the scopes, space-separated, the
   * person's live grant allows this client under its ceiling, whatever was
   * requested (`IDN-09`). A grant to nobody; the app's hint for asking again.
   */
  grantable_scope?: string;
}
