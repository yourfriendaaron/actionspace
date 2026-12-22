/**
 * The authorization-server stores: OAuth clients, service principals, consent,
 * authorization codes and refresh tokens (`JWT-16`, `JWT-17`, `IDN-04`–`IDN-09`).
 *
 * Codes and refresh tokens are stored and looked up only by hash. Single use
 * and rotation are conditional UPDATEs, so no read-then-write window exists.
 * A rotation first claims its parent's row (`redeemed_child`), then retires
 * the presented token, retires its siblings and issues its successor in one
 * statement. The rotation overlap (`JWT-16`) issues a sibling only through a
 * conditional UPDATE of the parent that checks its window, its live child, an
 * unclaimed `redeemed_child` and its successor cap in the same statement, so
 * an overlap and its live child's redemption serialize on the parent's lock
 * and whichever comes second sees the first: the sweep retires an earlier
 * sibling, or the overlap is refused. Locks are taken parent first.
 *
 * SECURITY: nothing here logs a token, code, secret or row (`SEC-05`).
 */

import type { SqlClient } from "../../db-client.js";
import { toDate, toOptionalDate, toOptionalString, toStringArray } from "../columns.js";

/** An OAuth client: `kernel.app`. `client_id` is `app.id`. */
export interface ClientRow {
  id: string;
  name: string;
  /** The canonical URI that becomes `aud` (`JWT-16`). */
  audience: string;
  /** The registered redirect list. Matched EXACTLY, string for string (`JWT-16`). */
  redirectUris: string[];
  isAgentClient: boolean;
  /** scrypt hash of a confidential client's secret; `undefined` is a PUBLIC client. */
  clientSecretHash: string | undefined;
  /** The fast keyed verifier written with the hash (`docs/adr/0045`); `undefined` when none was. */
  clientSecretMac: string | undefined;
  /**
   * Present on a client known by its Client ID Metadata Document
   * (`protocol/client-metadata.ts`): its id and name are the document's URL,
   * and it never holds a secret. Absent on a registered client.
   */
  kind?: "metadata";
}

export interface ClientStore {
  findById(clientId: string): Promise<ClientRow | undefined>;
  /**
   * Read by the exact `(name, audience)` pair: `audience` is not unique in
   * `kernel.app`, so an audience-only read could pick an arbitrary row.
   */
  findByNameAndAudience(name: string, audience: string): Promise<ClientRow | undefined>;
  /** Every ordinary (non-agent) client with a registered redirect list, by name. */
  listWebClients(): Promise<ClientRow[]>;
  /**
   * Set an existing app's redirect list and secret hash. UPDATE only, never
   * INSERT: a second row for one app's audience would make resource resolution
   * ambiguous. `undefined` when no ordinary app has that name: an agent client
   * row (the connector, or a retired one) is never re-registered here.
   */
  registerWebClient(input: {
    name: string;
    redirectUris: readonly string[];
    clientSecretHash: string;
    clientSecretMac: string;
  }): Promise<ClientRow | undefined>;
  /**
   * Register the approved agent connector. `undefined` when the name is held by
   * a non-agent row: the write never promotes an ordinary row or demotes an
   * agent one.
   */
  registerConnectorClient(input: {
    id: string;
    name: string;
    audience: string;
    redirectUris: readonly string[];
    clientSecretHash: string;
    clientSecretMac: string;
  }): Promise<ClientRow | undefined>;
  /**
   * Retire an agent client row in place: it takes `retiredName` (freeing its
   * name for a fresh registration) and an empty redirect list. The id, the
   * secret hash and the agent flag stay, so the row never becomes a public
   * client (a NULL hash is one). `undefined` when no agent client has that id
   * and name.
   */
  retireAgentClient(input: { id: string; name: string; retiredName: string }): Promise<ClientRow | undefined>;
  /**
   * Write a metadata-document client's row as its document now reads: inserted
   * on first sight, its audience and redirect list refreshed after. The row is
   * kind `metadata`, an agent client, with no secret, which is all the runtime
   * role's row policies let it write. `undefined` when the id is held by a
   * registered client, which is never touched.
   */
  upsertMetadataClient(input: {
    id: string;
    audience: string;
    redirectUris: readonly string[];
  }): Promise<ClientRow | undefined>;
}

/** A service principal: `kernel.service_principal`. `client_id` is its `id`. */
export interface ServicePrincipalRow {
  id: string;
  name: string;
  scopes: string[];
  clientSecretHash: string | undefined;
  /** The fast keyed verifier written with the hash (`docs/adr/0045`); `undefined` when none was. */
  clientSecretMac: string | undefined;
  revokedAt: Date | undefined;
  /** Set while suspended (`IDN-11`); every minting path refuses the principal until resume clears it. */
  suspendedAt?: Date | undefined;
}

/** A service principal as the operator's listing shows it: no secret, hash or verifier. */
export interface ServicePrincipalListing {
  id: string;
  name: string;
  scopes: string[];
  /** The principal is the grant of a registered agent client, whose id it shares (`IDN-04`). */
  agentClient: boolean;
  suspendedAt: Date | undefined;
  revokedAt: Date | undefined;
}

export interface ServicePrincipalStore {
  findById(id: string): Promise<ServicePrincipalRow | undefined>;
  /**
   * `clientSecretHash` and `clientSecretMac` are `null` for a grant linked to a
   * registered agent client: that row refuses standalone client_credentials
   * outright.
   */
  insert(input: {
    id: string;
    name: string;
    scopes: readonly string[];
    clientSecretHash: string | null;
    clientSecretMac: string | null;
    createdAt: Date;
  }): Promise<ServicePrincipalRow>;
  /**
   * Stamps `revoked_at`; every minting path then refuses the principal.
   * A second revoke changes nothing and returns `false`.
   */
  revoke(id: string, now: Date): Promise<boolean>;
  /**
   * Stamps `suspended_at` on a principal that is neither suspended nor
   * revoked; every minting path then refuses it until `resume`. `false` when
   * nothing was stamped.
   */
  suspend(id: string, now: Date): Promise<boolean>;
  /** Clears `suspended_at` on a suspended principal that is not revoked. `false` when nothing was cleared. */
  resume(id: string): Promise<boolean>;
  /** Every service principal, oldest first, each marked when it is a registered agent client's grant. */
  list(): Promise<ServicePrincipalListing[]>;
}

/**
 * One stored consent: the pair `(subject, client_id)` and the scopes approved,
 * and for a metadata-document client the fingerprint of the document approved.
 */
export interface ConsentRow {
  subject: string;
  clientId: string;
  grantedScopes: string[];
  grantedAt: Date;
  /** Present only for a metadata-document client (`kernel.consent.client_metadata_fingerprint`). */
  clientMetadataFingerprint?: string;
}

export interface ConsentStore {
  find(subject: string, clientId: string): Promise<ConsentRow | undefined>;
  /**
   * Records an approval for the pair, its primary key, in one atomic write.
   * The stored row's scopes, less `replaced`, are kept beside the approved
   * ones when it names the same metadata fingerprint (both none for a
   * registered client); a row for another document is replaced whole. The
   * approval's `grantedAt` and fingerprint stand. Two approvals at once each
   * keep the other's scopes.
   */
  record(consent: ConsentRow, replaced: readonly string[]): Promise<void>;
}

export interface AuthorizationCodeRow {
  codeHash: string;
  clientId: string;
  subject: string;
  redirectUri: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  resource: string;
  grantedScopes: string[];
  issuedAt: Date;
  expiresAt: Date;
  redeemedAt: Date | undefined;
  consumedAt: Date | undefined;
  /** The issue time of the kernel session that approved the code; absent on a code written before it was kept. */
  sessionIssuedAt?: Date;
}

export interface AuthorizationCodeStore {
  insert(code: Omit<AuthorizationCodeRow, "redeemedAt" | "consumedAt">): Promise<void>;
  findByHash(codeHash: string): Promise<AuthorizationCodeRow | undefined>;
  /** TRUE only for the call that consumed it; every later call is `false`. */
  consume(codeHash: string, now: Date): Promise<boolean>;
}

/**
 * A code's family id is this prefix and the code's hash, so a replay of a
 * burned code names the family it must revoke without a stored back-reference.
 */
export const CODE_FAMILY_PREFIX = "family:";

export interface RefreshTokenRow {
  id: string;
  familyId: string;
  tokenHash: string;
  subject: string;
  clientId: string;
  grantedScopes: string[];
  resource: string;
  issuedAt: Date;
  expiresAt: Date;
  lastRedeemedAt: Date | undefined;
  retiredAt: Date | undefined;
  revokedAt: Date | undefined;
  revokedReason: string | undefined;
  /** The token this one rotated from; `undefined` for the family's first, which a code founds. */
  rotatedFrom: string | undefined;
}

/** A token about to be issued: the row's own fields, before any redemption or revocation. */
export type NewRefreshToken = Omit<
  RefreshTokenRow,
  "lastRedeemedAt" | "retiredAt" | "revokedAt" | "revokedReason" | "rotatedFrom"
>;

/**
 * A rotation's outcome: `rotated` issued the successor; `spent` found the
 * presented token already retired or revoked and changed nothing; `revoked`
 * retired it but issued nothing, because the family was revoked.
 */
export type RotateOutcome = "rotated" | "spent" | "revoked";

export interface RefreshTokenStore {
  /** A family's first token. `false` when the family was revoked before the insert landed — the grant fails closed. */
  insert(token: NewRefreshToken): Promise<boolean>;
  findByHash(tokenHash: string): Promise<RefreshTokenRow | undefined>;
  /**
   * The normal redemption. A token with a parent first claims the parent's
   * row as its redeemed child (`spent` when another child holds the claim).
   * Then one statement retires the live presented token, retires its live
   * siblings (the other children of its own parent), and issues `token` as
   * its child, so a retired token always has its successor and nothing fails
   * between the two.
   */
  rotate(
    presented: Pick<RefreshTokenRow, "id" | "rotatedFrom">,
    token: NewRefreshToken,
    now: Date,
  ): Promise<RotateOutcome>;
  /**
   * The rotation overlap (`JWT-16`), in one statement: issues `token` as
   * another child of the retired presented token only while it retired less
   * than `overlap.seconds` before `now`, is unexpired, belongs to `token`'s
   * client and family, has a live child and no redeemed one, has minted fewer
   * than `overlap.successors` siblings, and its family has no revocation.
   * Never touches its `retired_at`. `false` is a replay.
   */
  overlap(
    presentedId: string,
    token: NewRefreshToken,
    now: Date,
    overlap: { seconds: number; successors: number },
  ): Promise<boolean>;
  /**
   * The replay response: the family is recorded as revoked, so no row joins it
   * later, and every row it already has is revoked. `true` only for the call
   * that recorded the revocation; a family already revoked, by any reason, is
   * `false`.
   */
  revokeFamily(familyId: string, reason: string, now: Date): Promise<boolean>;
  /**
   * Stamps `retired_at` on the live row, with no successor. `false` when it
   * was already retired or revoked.
   * @deprecated The refresh grant retires through `rotate`, which lands the
   * retire and its successor in one statement; nothing in the kernel calls this.
   */
  retire(id: string, now: Date): Promise<boolean>;
  /**
   * Clears `retired_at` on a row that has no child, so a redemption that
   * failed after a bare `retire` leaves the token redeemable. A revoked row, a
   * row of a family with a recorded revocation, and a row a token rotated from
   * keep their stamp, so a family never holds two live branches.
   * @deprecated `rotate` never leaves a token retired without its successor;
   * nothing in the kernel calls this.
   */
  unretire(id: string): Promise<void>;
  /**
   * Every family issued to one client ends, as `revokeFamily` ends one, and
   * every authorization code issued to it and not yet redeemed is spent, so
   * none founds another: a suspend or a resume (`IDN-11`). Returns how many
   * families this call recorded.
   */
  revokeClientFamilies(clientId: string, reason: string, now: Date): Promise<number>;
  /**
   * Every family issued to one person, on every client, ends as
   * `revokeClientFamilies` ends a client's: all access removed. Returns how
   * many families this call recorded.
   */
  revokeSubjectFamilies(subject: string, reason: string, now: Date): Promise<number>;
}

function toClient(raw: Record<string, unknown>): ClientRow {
  return {
    id: String(raw["id"]),
    name: String(raw["name"]),
    audience: String(raw["audience"]),
    redirectUris: toStringArray(raw["redirect_uris"]),
    isAgentClient: raw["is_agent_client"] === true || raw["is_agent_client"] === "true",
    clientSecretHash: toOptionalString(raw["client_secret_hash"]),
    clientSecretMac: toOptionalString(raw["client_secret_mac"]),
    ...(raw["kind"] === "metadata" ? { kind: "metadata" as const } : {}),
  };
}

export function createClientStore(client: SqlClient): ClientStore {
  return {
    async findById(clientId) {
      const result = await client.query(
        `SELECT id, name, audience, redirect_uris, is_agent_client, client_secret_hash, client_secret_mac, kind
           FROM kernel.app WHERE id = $1`,
        [clientId],
      );
      const raw = result.rows[0];
      return raw === undefined ? undefined : toClient(raw);
    },

    async findByNameAndAudience(name, audience) {
      const result = await client.query(
        `SELECT id, name, audience, redirect_uris, is_agent_client, client_secret_hash, client_secret_mac, kind
           FROM kernel.app WHERE name = $1 AND audience = $2`,
        [name, audience],
      );
      const raw = result.rows[0];
      return raw === undefined ? undefined : toClient(raw);
    },

    async listWebClients() {
      const result = await client.query(
        `SELECT id, name, audience, redirect_uris, is_agent_client, client_secret_hash, client_secret_mac, kind
           FROM kernel.app
          WHERE is_agent_client = false AND cardinality(redirect_uris) > 0
          ORDER BY name ASC`,
        [],
      );
      return result.rows.map((raw) => toClient(raw as Record<string, unknown>));
    },

    async registerWebClient(input) {
      // UPDATE only: an unknown name returns zero rows, never a new client.
      const result = await client.query(
        `SELECT * FROM kernel.register_web_client($1, $2::text[], $3, $4)`,
        [input.name, [...input.redirectUris], input.clientSecretHash, input.clientSecretMac],
      );
      const raw = result.rows[0];
      return raw === undefined ? undefined : toClient(raw);
    },

    async registerConnectorClient(input) {
      // `is_agent_client` is set on INSERT and absent from the UPDATE, so a
      // re-registration never demotes; the `WHERE kernel.app.is_agent_client`
      // guard means an ordinary row of the same name is never promoted.
      const result = await client.query(
        `SELECT * FROM kernel.register_connector_client($1, $2, $3, $4::text[], $5, $6)`,
        [input.id, input.name, input.audience, [...input.redirectUris], input.clientSecretHash, input.clientSecretMac],
      );
      const raw = result.rows[0];
      return raw === undefined ? undefined : toClient(raw);
    },

    async retireAgentClient(input) {
      const result = await client.query(
        `SELECT * FROM kernel.retire_agent_client($1, $2, $3)`,
        [input.id, input.name, input.retiredName],
      );
      const raw = result.rows[0];
      return raw === undefined ? undefined : toClient(raw);
    },

    async upsertMetadataClient(input) {
      // The name is the id: both are the document's URL, so neither collides with a registered client's.
      const result = await client.query(
        `INSERT INTO kernel.app (id, name, audience, redirect_uris, is_agent_client, kind)
         VALUES ($1, $1, $2, $3::text[], true, 'metadata')
         ON CONFLICT (id) DO UPDATE
           SET audience = EXCLUDED.audience, redirect_uris = EXCLUDED.redirect_uris
         WHERE kernel.app.kind = 'metadata'
         RETURNING id, name, audience, redirect_uris, is_agent_client, client_secret_hash, client_secret_mac, kind`,
        [input.id, input.audience, [...input.redirectUris]],
      );
      const raw = result.rows[0];
      return raw === undefined ? undefined : toClient(raw);
    },
  };
}

function toServicePrincipal(raw: Record<string, unknown>): ServicePrincipalRow {
  return {
    id: String(raw["id"]),
    name: String(raw["name"]),
    scopes: toStringArray(raw["scopes"]),
    clientSecretHash: toOptionalString(raw["client_secret_hash"]),
    clientSecretMac: toOptionalString(raw["client_secret_mac"]),
    revokedAt: toOptionalDate(raw["revoked_at"]),
    suspendedAt: toOptionalDate(raw["suspended_at"]),
  };
}

export function createServicePrincipalStore(client: SqlClient): ServicePrincipalStore {
  return {
    async findById(id) {
      const result = await client.query(
        `SELECT id, name, scopes, client_secret_hash, client_secret_mac, revoked_at, suspended_at
           FROM kernel.service_principal
          WHERE id = $1`,
        [id],
      );
      const raw = result.rows[0];
      return raw === undefined ? undefined : toServicePrincipal(raw);
    },

    async insert(input) {
      const result = await client.query(
        `INSERT INTO kernel.service_principal (id, name, scopes, client_secret_hash, client_secret_mac, created_at)
         VALUES ($1, $2, $3::text[], $4, $5, $6::timestamptz)
         RETURNING id, name, scopes, client_secret_hash, client_secret_mac, revoked_at, suspended_at`,
        [input.id, input.name, [...input.scopes], input.clientSecretHash, input.clientSecretMac, input.createdAt.toISOString()],
      );
      return toServicePrincipal(result.rows[0] as Record<string, unknown>);
    },

    async revoke(id, now) {
      // Conditional: only a live principal is stamped.
      const result = await client.query(
        `UPDATE kernel.service_principal
            SET revoked_at = $2::timestamptz
          WHERE id = $1 AND revoked_at IS NULL
          RETURNING id`,
        [id, now.toISOString()],
      );
      return result.rows.length > 0;
    },

    async suspend(id, now) {
      // Conditional: the first suspend's instant stands, and a revoked principal is never touched.
      const result = await client.query(
        `UPDATE kernel.service_principal
            SET suspended_at = $2::timestamptz
          WHERE id = $1 AND suspended_at IS NULL AND revoked_at IS NULL
          RETURNING id`,
        [id, now.toISOString()],
      );
      return result.rows.length > 0;
    },

    async resume(id) {
      // A revoked principal stays refused: resume never revives it (`IDN-11`).
      const result = await client.query(
        `UPDATE kernel.service_principal
            SET suspended_at = NULL
          WHERE id = $1 AND suspended_at IS NOT NULL AND revoked_at IS NULL
          RETURNING id`,
        [id],
      );
      return result.rows.length > 0;
    },

    async list() {
      // Only a registered agent client shares its principal's id; a metadata client has no principal.
      const result = await client.query(
        `SELECT p.id, p.name, p.scopes, p.suspended_at, p.revoked_at,
                COALESCE(a.is_agent_client AND a.kind = 'registered', false) AS agent_client
           FROM kernel.service_principal AS p
           LEFT JOIN kernel.app AS a ON a.id = p.id
          ORDER BY p.created_at ASC, p.id ASC`,
        [],
      );
      return result.rows.map((raw) => ({
        id: String(raw["id"]),
        name: String(raw["name"]),
        scopes: toStringArray(raw["scopes"]),
        agentClient: raw["agent_client"] === true || raw["agent_client"] === "true",
        suspendedAt: toOptionalDate(raw["suspended_at"]),
        revokedAt: toOptionalDate(raw["revoked_at"]),
      }));
    },
  };
}

export function createConsentStore(client: SqlClient): ConsentStore {
  return {
    async find(subject, clientId) {
      const result = await client.query(
        `SELECT subject, client_id, granted_scopes, granted_at, client_metadata_fingerprint
           FROM kernel.consent
          WHERE subject = $1 AND client_id = $2`,
        [subject, clientId],
      );
      const raw = result.rows[0];
      if (raw === undefined) return undefined;
      return {
        subject: String(raw["subject"]),
        clientId: String(raw["client_id"]),
        grantedScopes: toStringArray(raw["granted_scopes"]),
        grantedAt: toDate(raw["granted_at"]),
        ...(raw["client_metadata_fingerprint"] === null || raw["client_metadata_fingerprint"] === undefined
          ? {}
          : { clientMetadataFingerprint: String(raw["client_metadata_fingerprint"]) }),
      };
    },

    async record(consent, replaced) {
      // The merge reads the row the conflict locked, so a concurrent approval
      // is merged into, never overwritten. Kept scopes come first, in order.
      await client.query(
        `INSERT INTO kernel.consent AS c (subject, client_id, granted_scopes, granted_at, client_metadata_fingerprint)
         VALUES ($1, $2, ARRAY(SELECT scope FROM unnest($3::text[]) WITH ORDINALITY AS approved(scope, position) GROUP BY scope ORDER BY min(position)), $4::timestamptz, $5)
         ON CONFLICT (subject, client_id) DO UPDATE
           SET granted_scopes = ARRAY(
                 SELECT scope
                   FROM unnest(
                          CASE WHEN c.client_metadata_fingerprint IS NOT DISTINCT FROM EXCLUDED.client_metadata_fingerprint
                               THEN ARRAY(SELECT kept FROM unnest(c.granted_scopes) AS kept WHERE kept <> ALL ($6::text[]))
                               ELSE ARRAY[]::text[]
                          END || $3::text[]
                        ) WITH ORDINALITY AS merged(scope, position)
                  GROUP BY scope
                  ORDER BY min(position)),
               granted_at = EXCLUDED.granted_at,
               client_metadata_fingerprint = EXCLUDED.client_metadata_fingerprint`,
        [
          consent.subject,
          consent.clientId,
          consent.grantedScopes,
          consent.grantedAt.toISOString(),
          consent.clientMetadataFingerprint ?? null,
          replaced,
        ],
      );
    },
  };
}

function toCode(raw: Record<string, unknown>): AuthorizationCodeRow {
  return {
    codeHash: String(raw["code_hash"]),
    clientId: String(raw["client_id"]),
    subject: String(raw["subject"]),
    redirectUri: String(raw["redirect_uri"]),
    codeChallenge: String(raw["code_challenge"]),
    codeChallengeMethod: String(raw["code_challenge_method"]),
    resource: String(raw["resource"]),
    grantedScopes: toStringArray(raw["granted_scopes"]),
    issuedAt: toDate(raw["issued_at"]),
    expiresAt: toDate(raw["expires_at"]),
    redeemedAt: toOptionalDate(raw["redeemed_at"]),
    consumedAt: toOptionalDate(raw["consumed_at"]),
    ...(raw["session_issued_at"] == null ? {} : { sessionIssuedAt: toDate(raw["session_issued_at"]) }),
  };
}

export function createAuthorizationCodeStore(client: SqlClient): AuthorizationCodeStore {
  return {
    async insert(code) {
      await client.query(
        `INSERT INTO kernel.authorization_code
           (code_hash, client_id, subject, redirect_uri, code_challenge,
            code_challenge_method, resource, granted_scopes, issued_at, expires_at,
            session_issued_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::text[], $9::timestamptz, $10::timestamptz,
                 $11::timestamptz)`,
        [
          code.codeHash,
          code.clientId,
          code.subject,
          code.redirectUri,
          code.codeChallenge,
          code.codeChallengeMethod,
          code.resource,
          code.grantedScopes,
          code.issuedAt.toISOString(),
          code.expiresAt.toISOString(),
          code.sessionIssuedAt?.toISOString() ?? null,
        ],
      );
    },

    async findByHash(codeHash) {
      const result = await client.query(
        `SELECT code_hash, client_id, subject, redirect_uri, code_challenge,
                  code_challenge_method, resource, granted_scopes, issued_at, expires_at,
                  redeemed_at, consumed_at, session_issued_at
             FROM kernel.authorization_code WHERE code_hash = $1`,
        [codeHash],
      );
      const raw = result.rows[0];
      return raw === undefined ? undefined : toCode(raw);
    },

    async consume(codeHash, now) {
      // Single use (`JWT-16`): `consumed_at IS NULL` in one atomic statement.
      const result = await client.query(
        `UPDATE kernel.authorization_code
            SET consumed_at = $2::timestamptz,
                redeemed_at = COALESCE(redeemed_at, $2::timestamptz)
          WHERE code_hash = $1 AND consumed_at IS NULL
          RETURNING code_hash`,
        [codeHash, now.toISOString()],
      );
      return result.rows.length > 0;
    },
  };
}

function toRefresh(raw: Record<string, unknown>): RefreshTokenRow {
  return {
    id: String(raw["id"]),
    familyId: String(raw["family_id"]),
    tokenHash: String(raw["token_hash"]),
    subject: String(raw["subject"]),
    clientId: String(raw["client_id"]),
    grantedScopes: toStringArray(raw["granted_scopes"]),
    resource: String(raw["resource"]),
    issuedAt: toDate(raw["issued_at"]),
    expiresAt: toDate(raw["expires_at"]),
    lastRedeemedAt: toOptionalDate(raw["last_redeemed_at"]),
    retiredAt: toOptionalDate(raw["retired_at"]),
    revokedAt: toOptionalDate(raw["revoked_at"]),
    revokedReason: toOptionalString(raw["revoked_reason"]),
    rotatedFrom: toOptionalString(raw["rotated_from"]),
  };
}

/** The new row's values, `$1`–`$9`, in the order every insert below names its columns. */
function refreshValues(token: NewRefreshToken): unknown[] {
  return [
    token.id,
    token.familyId,
    token.tokenHash,
    token.subject,
    token.clientId,
    token.grantedScopes,
    token.resource,
    token.issuedAt.toISOString(),
    token.expiresAt.toISOString(),
  ];
}

export function createRefreshTokenStore(client: SqlClient): RefreshTokenStore {
  // Every issue below joins only a family with no revoked member and no
  // recorded revocation, closing the race where a replay's `revokeFamily`
  // lands between the read and the write, the family's first row included.
  return {
    async insert(token) {
      // `false` is a revocation that landed after a code's `consume`; the grant fails closed.
      const result = await client.query(
        `INSERT INTO kernel.refresh_token
           (id, family_id, token_hash, subject, client_id, granted_scopes, resource,
            issued_at, expires_at)
         SELECT $1, $2, $3, $4, $5, $6::text[], $7, $8::timestamptz, $9::timestamptz
          WHERE NOT EXISTS (
                SELECT 1 FROM kernel.refresh_token WHERE family_id = $2 AND revoked_at IS NOT NULL
              )
              AND NOT EXISTS (SELECT 1 FROM kernel.refresh_family_revocation WHERE family_id = $2)
          RETURNING id`,
        refreshValues(token),
      );
      return result.rows.length > 0;
    },

    async rotate(presented, token, now) {
      // First the claim on the parent's row: it takes the parent's lock, so it
      // waits for an overlap in flight on that parent, and an overlap after it
      // is refused (`redeemed_child IS NULL`, re-checked after the lock wait).
      // A sibling that finds the parent claimed by another child is spent: its
      // line was redeemed past it. The claim is idempotent for the same child,
      // so a retry after a failure below claims again. The parent always
      // exists while a child is live: retention removes a family only whole.
      if (presented.rotatedFrom !== undefined) {
        const claimed = await client.query(
          `UPDATE kernel.refresh_token
              SET redeemed_child = $2
            WHERE id = $1 AND family_id = $3 AND (redeemed_child IS NULL OR redeemed_child = $2)
            RETURNING id`,
          [presented.rotatedFrom, presented.id, token.familyId],
        );
        if (claimed.rows.length === 0) return "spent";
      }
      // Then one statement from a fresh snapshot, so its sibling sweep sees
      // every sibling an overlap committed before the claim: of two concurrent
      // redemptions only one retires the presented row (the loser waits on its
      // lock, then finds it retired), and the winner's successor is committed
      // with the retire, so the loser's overlap sees it. A revoked family must
      // not re-live. Locks run parent first, then the presented row and its
      // siblings, everywhere.
      const result = await client.query(
        `WITH retired AS (
           UPDATE kernel.refresh_token AS t
              SET retired_at = $11::timestamptz,
                  last_redeemed_at = COALESCE(t.last_redeemed_at, $11::timestamptz)
            WHERE t.id = $10 AND t.family_id = $2 AND t.retired_at IS NULL AND t.revoked_at IS NULL
              AND (
                t.rotated_from IS NULL
                OR EXISTS (
                  SELECT 1 FROM kernel.refresh_token AS p WHERE p.id = t.rotated_from AND p.redeemed_child = t.id
                )
              )
            RETURNING t.id, t.rotated_from
         ), siblings AS (
           UPDATE kernel.refresh_token AS s
              SET retired_at = $11::timestamptz
             FROM retired
            WHERE s.family_id = $2 AND s.rotated_from = retired.rotated_from AND s.id <> retired.id
              AND s.retired_at IS NULL AND s.revoked_at IS NULL
            RETURNING s.id
         ), issued AS (
           INSERT INTO kernel.refresh_token
             (id, family_id, token_hash, subject, client_id, granted_scopes, resource,
              issued_at, expires_at, rotated_from)
           SELECT $1, $2, $3, $4, $5, $6::text[], $7, $8::timestamptz, $9::timestamptz, retired.id
             FROM retired
            WHERE NOT EXISTS (
                SELECT 1 FROM kernel.refresh_token WHERE family_id = $2 AND revoked_at IS NOT NULL
              )
              AND NOT EXISTS (SELECT 1 FROM kernel.refresh_family_revocation WHERE family_id = $2)
            RETURNING id
         )
         SELECT (SELECT count(*)::int FROM retired) AS retired,
                (SELECT count(*)::int FROM issued) AS issued,
                (SELECT count(*)::int FROM siblings) AS siblings`,
        [...refreshValues(token), presented.id, now.toISOString()],
      );
      const row = result.rows[0];
      if (Number(row?.["retired"] ?? 0) === 0) return "spent";
      return Number(row?.["issued"] ?? 0) > 0 ? "rotated" : "revoked";
    },

    async overlap(presentedId, token, now, overlap) {
      // Every condition is on the parent row's UPDATE: two concurrent overlaps,
      // or an overlap and its live child's redemption claiming this row,
      // serialize on its lock, and the later one re-reads `overlap_successors`
      // and `redeemed_child` after the first commits, so the cap holds and no
      // sibling is issued once a child was redeemed. `retired_at` is left as it is.
      const result = await client.query(
        `WITH parent AS (
           UPDATE kernel.refresh_token AS p
              SET overlap_successors = p.overlap_successors + 1
            WHERE p.id = $10 AND p.family_id = $2 AND p.client_id = $5
              AND p.revoked_at IS NULL
              AND p.redeemed_child IS NULL
              AND p.retired_at IS NOT NULL
              AND p.retired_at > $11::timestamptz - make_interval(secs => $12::double precision)
              AND p.expires_at > $11::timestamptz
              AND p.overlap_successors < $13::int
              AND EXISTS (
                SELECT 1 FROM kernel.refresh_token AS c
                 WHERE c.rotated_from = p.id AND c.family_id = p.family_id
                   AND c.retired_at IS NULL AND c.revoked_at IS NULL
              )
              AND NOT EXISTS (
                SELECT 1 FROM kernel.refresh_token WHERE family_id = $2 AND revoked_at IS NOT NULL
              )
              AND NOT EXISTS (SELECT 1 FROM kernel.refresh_family_revocation WHERE family_id = $2)
            RETURNING p.id
         )
         INSERT INTO kernel.refresh_token
           (id, family_id, token_hash, subject, client_id, granted_scopes, resource,
            issued_at, expires_at, rotated_from)
         SELECT $1, $2, $3, $4, $5, $6::text[], $7, $8::timestamptz, $9::timestamptz, parent.id
           FROM parent
         RETURNING id`,
        [...refreshValues(token), presentedId, now.toISOString(), overlap.seconds, overlap.successors],
      );
      return result.rows.length > 0;
    },

    async findByHash(tokenHash) {
      const result = await client.query(
        `SELECT id, family_id, token_hash, subject, client_id, granted_scopes,
                  resource, issued_at, expires_at, last_redeemed_at, retired_at,
                  revoked_at, revoked_reason, rotated_from
             FROM kernel.refresh_token WHERE token_hash = $1`,
        [tokenHash],
      );
      const raw = result.rows[0];
      return raw === undefined ? undefined : toRefresh(raw);
    },

    async retire(id, now) {
      const result = await client.query(
        `UPDATE kernel.refresh_token
            SET retired_at = $2::timestamptz,
                last_redeemed_at = COALESCE(last_redeemed_at, $2::timestamptz)
          WHERE id = $1 AND retired_at IS NULL AND revoked_at IS NULL
          RETURNING id`,
        [id, now.toISOString()],
      );
      return result.rows.length > 0;
    },

    async unretire(id) {
      await client.query(
        `UPDATE kernel.refresh_token AS t
            SET retired_at = NULL
          WHERE t.id = $1 AND t.revoked_at IS NULL
            AND NOT EXISTS (
              SELECT 1 FROM kernel.refresh_family_revocation AS r WHERE r.family_id = t.family_id
            )
            AND NOT EXISTS (SELECT 1 FROM kernel.refresh_token AS c WHERE c.rotated_from = t.id)`,
        [id],
      );
    },

    async revokeFamily(familyId, reason, now) {
      // Recorded by id first, so the revocation holds before the family has a
      // row; a family keeps the reason it was first revoked with.
      const recorded = await client.query(
        `INSERT INTO kernel.refresh_family_revocation (family_id, reason, revoked_at)
         VALUES ($1, $2, $3::timestamptz)
         ON CONFLICT (family_id) DO NOTHING
         RETURNING family_id`,
        [familyId, reason, now.toISOString()],
      );
      await client.query(
        `UPDATE kernel.refresh_token
            SET revoked_at = COALESCE(revoked_at, $3::timestamptz),
                revoked_reason = COALESCE(revoked_reason, $2)
          WHERE family_id = $1`,
        [familyId, reason, now.toISOString()],
      );
      return recorded.rows.length > 0;
    },

    async revokeClientFamilies(clientId, reason, now) {
      // First, so a redemption that spends its code after this finds it spent.
      await client.query(
        `UPDATE kernel.authorization_code SET consumed_at = $2::timestamptz WHERE client_id = $1 AND consumed_at IS NULL`,
        [clientId, now.toISOString()],
      );
      // Each family is recorded first, as `revokeFamily` records one, so a
      // rotation racing this call cannot add a row to a family it ended.
      const recorded = await client.query(
        `INSERT INTO kernel.refresh_family_revocation (family_id, reason, revoked_at)
         SELECT DISTINCT family_id, $2, $3::timestamptz
           FROM kernel.refresh_token
          WHERE client_id = $1 AND revoked_at IS NULL
         ON CONFLICT (family_id) DO NOTHING
         RETURNING family_id`,
        [clientId, reason, now.toISOString()],
      );
      await client.query(
        `UPDATE kernel.refresh_token
            SET revoked_at = $3::timestamptz,
                revoked_reason = $2
          WHERE client_id = $1 AND revoked_at IS NULL`,
        [clientId, reason, now.toISOString()],
      );
      return recorded.rows.length;
    },

    async revokeSubjectFamilies(subject, reason, now) {
      // Recorded first, as `revokeClientFamilies` records them.
      const recorded = await client.query(
        `INSERT INTO kernel.refresh_family_revocation (family_id, reason, revoked_at)
         SELECT DISTINCT family_id, $2, $3::timestamptz
           FROM kernel.refresh_token
          WHERE subject = $1 AND revoked_at IS NULL
         ON CONFLICT (family_id) DO NOTHING
         RETURNING family_id`,
        [subject, reason, now.toISOString()],
      );
      await client.query(
        `UPDATE kernel.refresh_token
            SET revoked_at = $3::timestamptz,
                revoked_reason = $2
          WHERE subject = $1 AND revoked_at IS NULL`,
        [subject, reason, now.toISOString()],
      );
      return recorded.rows.length;
    },
  };
}
