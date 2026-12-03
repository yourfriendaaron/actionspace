// SECURITY: the gate that keeps the stand-in out of every environment but local, and its closed registration, `contracts/security.md` "Security-sensitive paths".
/**
 * What the stand-in identity provider is allowed to be
 * (`contracts/guides/environments.md` "The local real stack"): the local sign-in of a manifest
 * whose `environment` is `local` and whose `identity_provider` is
 * `local_stand_in`, serving one relying party (the kernel, `IDN-10`) the
 * seeded identities of that manifest. Pure: it reads what it is handed.
 */

import { validateEnvironmentManifest } from "@yourfriendaaron/capability";
import type { EnvironmentManifest, EnvironmentManifestRelyingParty } from "@yourfriendaaron/capability";

export const STAND_IN_REFUSALS = [
  "environment_not_local",
  "identity_provider_not_stand_in",
  "no_seeded_identity",
  "duplicate_seeded_identity",
  "seeded_identity_invalid",
  "relying_party_invalid",
  "manifest_invalid",
  "email_domain_invalid",
  "port_invalid",
] as const;
export type StandInRefusalReason = (typeof STAND_IN_REFUSALS)[number];

/** The stand-in will not start. The message names the rule, never a manifest value (`SEC-05`). */
export class StandInRefused extends Error {
  readonly reason: StandInRefusalReason;

  constructor(reason: StandInRefusalReason, message: string) {
    super(`stand-in identity provider refused (${reason}): ${message}`);
    this.name = "StandInRefused";
    this.reason = reason;
  }
}

/** A seeded identity as the stand-in presents it. */
export interface StandInIdentity {
  /** The seed entry's `id`, which is also the chooser's value. */
  id: string;
  /** The stable subject the ID token carries as `sub`: the seed `id`, the same on every boot and machine. */
  sub: string;
  /** Synthetic (`SEC-20`): `<id>@<emailDomain>`. */
  email: string;
  name: string;
  /** The seed entry's `purpose`, shown in the chooser. */
  purpose: string;
}

/** A reserved top-level domain (RFC 2606), so a seeded address can never be delivered to. */
export const DEFAULT_STAND_IN_EMAIL_DOMAIN = "stand-in.test";

const DOMAIN_SHAPE = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** A seed id becomes a subject, an address local part and a form value, so it is held to one plain shape. */
const SEED_ID_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** RFC 6749 appendix A.1 (`VSCHAR`), bounded. */
const CLIENT_ID_SHAPE = /^[\x20-\x7e]{1,256}$/;

/**
 * The seeded identities of a manifest, in seed order. Throws `StandInRefused`
 * when there is none to choose, two share an id, or an id is not a plain token.
 */
export function standInIdentities(
  manifest: Readonly<EnvironmentManifest>,
  emailDomain: string = DEFAULT_STAND_IN_EMAIL_DOMAIN,
): StandInIdentity[] {
  if (!DOMAIN_SHAPE.test(emailDomain)) {
    throw new StandInRefused("email_domain_invalid", "emailDomain is not a lower-case domain name");
  }
  const seeded = manifest.seed?.identities ?? [];
  if (seeded.length === 0) {
    throw new StandInRefused("no_seeded_identity", "seed.identities is empty, so there is no one to sign in as");
  }
  // Keyed on the lowercased id: the synthetic address lowercases it, so ids
  // that differ only in case would share one address.
  const seen = new Set<string>();
  return seeded.map((entry, index) => {
    if (!SEED_ID_SHAPE.test(entry.id)) {
      throw new StandInRefused(
        "seeded_identity_invalid",
        `seed.identities[${String(index)}].id is not letters, digits, ".", "_" or "-" (64 at most)`,
      );
    }
    if (seen.has(entry.id.toLowerCase())) {
      throw new StandInRefused(
        "duplicate_seeded_identity",
        `seed.identities[${String(index)}].id repeats an earlier entry`,
      );
    }
    seen.add(entry.id.toLowerCase());
    return {
      id: entry.id,
      sub: entry.id,
      email: `${entry.id.toLowerCase()}@${emailDomain}`,
      name: entry.id,
      purpose: entry.purpose,
    };
  });
}

/**
 * The start refusal (`contracts/guides/environments.md` "Closed within an environment", the local sign-in outside `local`, held
 * here as well as in the manifest loader): throws `StandInRefused` unless the
 * manifest is local with the `local_stand_in` identity provider, its
 * `identity_provider.relying_party` callback sits at its issuer, and the
 * manifest has no finding of that section. Returns that registration, the stand-in's
 * only one: the kernel, the platform's sole relying party (`IDN-10`).
 *
 * The manifest is validated here as the loader validates it, so the stand-in
 * serves no manifest the boot would refuse, whoever built the object. The one
 * rule left to the loader is the production hostname outside production: it
 * needs the production manifest, which the stand-in is not handed.
 */
export function assertStandInAllowed(manifest: Readonly<EnvironmentManifest>): EnvironmentManifestRelyingParty {
  if (manifest.environment !== "local") {
    throw new StandInRefused("environment_not_local", "environment is not local");
  }
  if (manifest.identity_provider.kind !== "local_stand_in") {
    throw new StandInRefused(
      "identity_provider_not_stand_in",
      "identity_provider.kind is not local_stand_in",
    );
  }
  // A manifest that did not come through `loadEnvironmentManifest` may hold none.
  const relyingParty = (manifest.identity_provider as { relying_party?: EnvironmentManifestRelyingParty })
    .relying_party;
  if (
    relyingParty === undefined ||
    typeof relyingParty.client_id !== "string" ||
    !CLIENT_ID_SHAPE.test(relyingParty.client_id) ||
    typeof relyingParty.redirect_uri !== "string"
  ) {
    throw new StandInRefused(
      "relying_party_invalid",
      "identity_provider.relying_party has no printable ASCII client_id or no redirect_uri",
    );
  }
  let redirect: URL;
  let issuer: URL;
  try {
    redirect = new URL(relyingParty.redirect_uri);
    issuer = new URL(manifest.issuer);
  } catch {
    throw new StandInRefused(
      "relying_party_invalid",
      "identity_provider.relying_party.redirect_uri or issuer is not a URL",
    );
  }
  if (redirect.origin !== issuer.origin) {
    throw new StandInRefused(
      "relying_party_invalid",
      "identity_provider.relying_party.redirect_uri is not at the issuer, so it is not the kernel's callback",
    );
  }
  if (redirect.hash !== "" || redirect.username !== "" || redirect.password !== "") {
    throw new StandInRefused(
      "relying_party_invalid",
      "identity_provider.relying_party.redirect_uri carries a fragment or credentials",
    );
  }
  if (redirect.href !== relyingParty.redirect_uri) {
    throw new StandInRefused(
      "relying_party_invalid",
      "identity_provider.relying_party.redirect_uri is not in canonical form",
    );
  }
  const findings = validateEnvironmentManifest(manifest, { productionHostnames: [] });
  if (findings.length > 0) {
    throw new StandInRefused(
      "manifest_invalid",
      `the manifest has ${String(findings.length)} finding(s) of contracts/guides/environments.md "Closed within an environment": ${findings
        .map((found) => `${found.finding} at ${found.field}`)
        .join(", ")}`,
    );
  }
  return relyingParty;
}
