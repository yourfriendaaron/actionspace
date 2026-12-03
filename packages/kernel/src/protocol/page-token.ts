/**
 * The access token behind a kernel admin page request (the admin home, the
 * Authorization page, the kill switch and the spend page). The kernel's signed
 * session cookie names the signed-in person; this mints a short-lived
 * kernel-audience token for that person through the one mint
 * (`identity/claims.ts`), and the page hands it to
 * the one verifier (`SEC-02`) before any capability runs. The token never
 * leaves the process: it is not set as a cookie and never reaches the browser.
 *
 * SECURITY:
 * - A user token only, never `act`: the pages are the first-party human
 *   session the human-only spend-policy write is reserved for.
 * - Scopes are the page's own short list (the surface passes it) ∩ the
 *   person's live kernel grant ∩
 *   the ordinary kernel ceiling (`JWT-17`), resolved at every request, so a
 *   revoked `kernel.admin` grant loses the pages on the next request and a
 *   person without it gets a token the pipeline refuses (`403`).
 * - Sixty seconds: one request's worth, far under `JWT-05`'s user ceiling.
 * - Nothing here logs (`JWT-08`, `SEC-05`).
 */

import { mintToken, resolveRolesForToken, resolveScopes } from "../identity/claims.js";
import { ordinaryClientCeiling } from "../identity/client-policy.js";
import { effectiveScopes, roleNameRows } from "../domain/grants.js";
import type { TokenDeps } from "./token.js";
import { AccountStandingUnavailable, requireLiveAccount } from "./token-issue.js";
import { OAuthError } from "./oauth.js";
import type { KernelUserRow } from "../db/identity/users.js";
import { ServiceUnavailable } from "@yourfriendaaron/capability";
import { sessionEndedFor } from "../identity/session-cutoff.js";

/** The app whose grant and ceiling bound the token: the kernel's own. */
const PAGE_APP = "kernel";

/** One request's worth. */
export const PAGE_TOKEN_LIFETIME_SECONDS = 60;

/** A session subject the kernel does not hold mints nothing. */
export class PageSessionUnknownUser extends Error {
  constructor() {
    super("the session names a user the kernel does not hold");
    this.name = "PageSessionUnknownUser";
  }
}

export type PageTokenDeps = Pick<TokenDeps, "grants" | "users" | "activeSigningKey" | "now" | "issuer"> &
  Partial<Pick<TokenDeps, "accounts" | "refreshTokens">>;

/**
 * A page or inbox mint asks the account gate as every person mint does
 * (`IDN-09c`), so a kernel session outlives no disablement past the bound: a
 * person disabled or gone is `PageSessionUnknownUser` (sign in again, which
 * the provider refuses), and no answer past the grace is the page's `503`.
 */
export async function requirePageAccount(
  deps: Partial<Pick<TokenDeps, "accounts" | "refreshTokens">>,
  user: Pick<KernelUserRow, "subject" | "idpSub">,
  now: Date,
): Promise<void> {
  try {
    await requireLiveAccount(deps, user, now);
  } catch (err) {
    if (err instanceof AccountStandingUnavailable) {
      throw new ServiceUnavailable("The identity provider could not confirm the account. Retry.");
    }
    if (err instanceof OAuthError) throw new PageSessionUnknownUser();
    throw err;
  }
}

/**
 * Mint the page request's token for the session subject; `audience` is the
 * kernel's own. `sessionIssuedAt` is the session's own issue time: a session
 * issued at or before the person's cut-off (`end_person_sessions`) mints
 * nothing, as an unknown person does.
 */
export async function mintPageToken(
  deps: PageTokenDeps,
  input: { subject: string; sessionIssuedAt: Date; audience: string; requested: readonly string[] },
): Promise<string> {
  const now = (deps.now ?? (() => new Date()))();
  const user = await deps.users.findBySubject(input.subject);
  if (user === undefined) throw new PageSessionUnknownUser();
  if (sessionEndedFor(user, input.sessionIssuedAt)) throw new PageSessionUnknownUser();
  await requirePageAccount(deps, user, now);
  const ceiling = ordinaryClientCeiling(PAGE_APP);
  if (ceiling === undefined) {
    throw new Error("the kernel's ordinary issuance ceiling is missing (JWT-17)");
  }
  const effective = await effectiveScopes(deps.grants, input.subject, PAGE_APP);
  const scopes = resolveScopes({
    requested: input.requested,
    effectivePrincipalGrant: effective,
    issuanceCeiling: ceiling,
  });
  const roles = resolveRolesForToken(await roleNameRows(deps.grants, input.subject, PAGE_APP));
  const minted = await mintToken({
    signingKey: await deps.activeSigningKey(now),
    audience: input.audience,
    subject: input.subject,
    principalType: "user",
    email: user.email,
    scopes,
    roles,
    issuanceCeiling: ceiling,
    lifetimeSeconds: PAGE_TOKEN_LIFETIME_SECONDS,
    now,
    ...(deps.issuer === undefined ? {} : { issuer: deps.issuer }),
  });
  return minted.token;
}
