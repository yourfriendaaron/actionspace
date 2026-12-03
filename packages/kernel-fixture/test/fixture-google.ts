/**
 * A fixture Google issuer with no network: it signs ID tokens with a key it
 * generates, publishes that key at its JWKS URI, and answers its token
 * endpoint for the codes a test issues, through one `fetch` the test installs.
 * Every other URL is refused, so a test that reached the network would fail.
 *
 * Its identities are synthetic (`SEC-20`): `example.com` people with made-up
 * subjects, and no real account.
 */

import { exportJWK, generateKeyPair, SignJWT } from "jose";
import type { CryptoKey, JWK, JWTPayload } from "jose";

export const GOOGLE_FIXTURE_ORIGIN = "https://accounts.google.fixture.test";
export const AUTHORIZE_ENDPOINT = `${GOOGLE_FIXTURE_ORIGIN}/o/oauth2/v2/auth`;
export const TOKEN_ENDPOINT = `${GOOGLE_FIXTURE_ORIGIN}/token`;
export const JWKS_URI = `${GOOGLE_FIXTURE_ORIGIN}/oauth2/v3/certs`;

/** The claims a Google ID token carries for one person, and the issuer spelling it is signed under. */
export interface FixturePerson {
  sub: string;
  email: string;
  hd?: string | undefined;
  email_verified?: boolean | undefined;
  name?: string | undefined;
  issuer?: "https://accounts.google.com" | "accounts.google.com";
}

export interface FixtureGoogle {
  /** Install as the global `fetch` and as the verifier's JWKS fetch. */
  fetch: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  /** The code the person's browser returns with, redeemed once for their ID token. */
  issueCode(person: FixturePerson): string;
  /** What the token endpoint was sent, for each exchange. */
  readonly exchanges: URLSearchParams[];
}

interface SigningKey {
  privateKey: CryptoKey;
  jwk: JWK;
}

async function signingKey(): Promise<SigningKey> {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  return { privateKey, jwk: { ...(await exportJWK(publicKey)), kid: "fixture-google-1", alg: "RS256", use: "sig" } };
}

export async function createFixtureGoogle(options: { clientId: string; clientSecret: string }): Promise<FixtureGoogle> {
  const key = await signingKey();
  const codes = new Map<string, FixturePerson>();
  const exchanges: URLSearchParams[] = [];
  let issued = 0;

  async function idToken(person: FixturePerson): Promise<string> {
    const claims: JWTPayload = {
      sub: person.sub,
      email: person.email,
      email_verified: person.email_verified ?? true,
      ...(person.hd === undefined ? {} : { hd: person.hd }),
      ...(person.name === undefined ? {} : { name: person.name }),
      azp: options.clientId,
    };
    return new SignJWT(claims)
      .setProtectedHeader({ alg: "RS256", kid: key.jwk.kid ?? "" })
      .setIssuer(person.issuer ?? "https://accounts.google.com")
      .setAudience(options.clientId)
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(key.privateKey);
  }

  async function token(body: URLSearchParams): Promise<Response> {
    exchanges.push(body);
    const person = codes.get(body.get("code") ?? "");
    const authenticated =
      body.get("client_id") === options.clientId &&
      body.get("client_secret") === options.clientSecret &&
      body.get("grant_type") === "authorization_code" &&
      (body.get("code_verifier") ?? "") !== "";
    if (person === undefined || !authenticated) {
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    }
    codes.delete(body.get("code") ?? "");
    return Response.json({ access_token: "fixture-access-token", token_type: "Bearer", expires_in: 3599, id_token: await idToken(person) });
  }

  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === JWKS_URI) return Response.json({ keys: [key.jwk] });
    if (url === TOKEN_ENDPOINT && init?.method === "POST") return token(new URLSearchParams(String(init.body)));
    throw new Error(`the fixture Google issuer refuses ${url}: no test reaches the network`);
  };

  return {
    fetch,
    issueCode(person) {
      issued += 1;
      const code = `fixture-code-${String(issued)}`;
      codes.set(code, person);
      return code;
    },
    exchanges,
  };
}
