/**
 * The evaluation job's exchange (`IDN-04`): a client of the kernel's token
 * endpoint that presents `act_sub` under the app's own client credentials
 * (RFC 8693, the consent-founded leg, ADR-0023). The kernel grants only with
 * the subscriber's stored consent for the app, and narrows the scopes to the
 * requested ones the subscriber still holds (`JWT-17`); the app's verifier
 * turns the access token into the context the run invokes under.
 *
 * The same exchange answers whether the app holds a user's consent at all,
 * which subscribing needs: an app cannot read the kernel's consent store, so
 * `subscribeConsent` asks the kernel and, where there is none, hands back the
 * kernel's consent page for the user to grant it.
 *
 * SECURITY: the client secret is read through its accessor at each call and
 * never logged; nothing the kernel sends is logged or rethrown, only its
 * status and its fixed `error` code are read (`SEC-05`, `JWT-08`).
 */
import { fetchWithDeadline } from "../../index.js";
import type { AuthzContext, Logger, MetricEvaluationExchange, MetricEvaluationGrant } from "../../index.js";
import type { SubscribeConsent } from "./page.js";

/** RFC 8693's grant type. */
export const TOKEN_EXCHANGE_GRANT = "urn:ietf:params:oauth:grant-type:token-exchange";

/** The token endpoint's deadline (`ARCH-21b`), inside the evaluation's own timeout. */
const EXCHANGE_DEADLINE_MS = 5_000;

export interface KernelExchangeOptions {
  /** The kernel's `/token`. */
  tokenEndpoint: string;
  /** The app's client at the kernel, the one the user consented to. */
  clientId: string;
  /** SECRET. Read at each call, never kept or logged. */
  clientSecret: () => string;
  /** The app's audience: the resource the delegated token is for (RFC 8707). */
  resource: string;
  /** The app's verifier over a fresh token (`createKernelVerifier`'s `verify`). */
  verify: (token: string, correlation_id: string) => Promise<AuthzContext>;
  logger: Logger;
  /** Default `globalThis.fetch`. */
  fetch?: typeof globalThis.fetch;
}

/** The kernel refused the exchange with a status other than a missing consent. */
export class KernelExchangeFailed extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`The kernel refused the token exchange with status ${String(status)}.`);
    this.name = "KernelExchangeFailed";
    this.status = status;
  }
}

/**
 * RFC 6749 §2.3.1 with Appendix B: the credential is form-encoded as
 * `application/x-www-form-urlencoded`, which leaves `A-Z a-z 0-9 - . _ *` and
 * writes a space as `+`. `encodeURIComponent` is not that: it leaves
 * `! ' ( )` unescaped.
 */
function formEncoded(value: string): string {
  return new URLSearchParams([["", value]]).toString().slice(1);
}

/** `client_secret_basic` (RFC 6749 §2.3.1): each part form-encoded before it is joined. */
function basic(clientId: string, secret: string): string {
  return `Basic ${btoa(`${formEncoded(clientId)}:${formEncoded(secret)}`)}`;
}

async function oauthErrorCode(response: Response): Promise<string | undefined> {
  const body: unknown = await response.json().catch(() => undefined);
  const code = typeof body === "object" && body !== null ? (body as { error?: unknown }).error : undefined;
  return typeof code === "string" ? code : undefined;
}

/**
 * `MetricEvaluationExchange` over the kernel's `/token`. The kernel answers a
 * missing or revoked consent, and a subject it no longer knows, with
 * `invalid_grant`: that is the refusal the job records as a denial. Any other
 * refusal, or no answer, throws, so the job records a failure and leaves the
 * subscription due.
 */
export function createKernelExchange(options: KernelExchangeOptions): MetricEvaluationExchange {
  return async ({ act_sub, scopes, correlation_id }): Promise<MetricEvaluationGrant> => {
    const body = new URLSearchParams({
      grant_type: TOKEN_EXCHANGE_GRANT,
      act_sub,
      scope: [...scopes].sort().join(" "),
      resource: options.resource,
    });
    const response = await fetchWithDeadline(options.tokenEndpoint, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        authorization: basic(options.clientId, options.clientSecret()),
      },
      body: body.toString(),
      deadlineMs: EXCHANGE_DEADLINE_MS,
      // A grant mints a token: a lost answer is not sent again.
      retry: false,
      target: "kernel_token_exchange",
      correlationId: correlation_id,
      logger: options.logger,
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    });
    if (response.status === 400 && (await oauthErrorCode(response)) === "invalid_grant") {
      return { refused: "consent_revoked" };
    }
    if (!response.ok) throw new KernelExchangeFailed(response.status);
    const token: unknown = await response.json();
    const access = typeof token === "object" && token !== null ? (token as { access_token?: unknown }).access_token : undefined;
    if (typeof access !== "string" || access === "") throw new KernelExchangeFailed(response.status);
    return { granted: await options.verify(access, correlation_id) };
  };
}

/**
 * Asks the kernel, through the exchange, whether it holds `act_sub`'s consent
 * for the app with the scopes a subscription runs under. With none, the
 * answer is the kernel's consent page (`consentPage`, the host's authorize
 * URL for the app's client asking those scopes and returning to the page),
 * and the page sends the user there before it subscribes. The token a grant
 * mints is not kept: the evaluation asks for its own each run.
 */
export async function subscribeConsent(
  exchange: MetricEvaluationExchange,
  request: { readonly act_sub: string; readonly scopes: readonly string[]; readonly correlation_id: string },
  consentPage: (scopes: readonly string[]) => string,
): Promise<SubscribeConsent> {
  const grant = await exchange(request);
  return "granted" in grant ? { granted: true } : { consent_url: consentPage(request.scopes) };
}
