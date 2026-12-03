// SECURITY: the boot refusal for an environment's trust lists; a defect here admits a mixed manifest, `contracts/security.md` "Security-sensitive paths".
/**
 * The environment manifest (`contracts/guides/environments.md` "The environment manifest") and its
 * boot refusal ("Closed within an environment", `WF-21`). `validateEnvironmentManifest` is pure: it reads
 * the manifest and the production hostnames it is handed, never the process
 * environment, a request or the network, so the same check runs at boot and in
 * `ci` over the committed manifests. `loadEnvironmentManifest` is the boot
 * entry: it throws on any finding and otherwise returns the frozen manifest.
 *
 * A finding names its rule and the field, never the value (`SEC-05`).
 */

import { z } from "zod";

export const CLIENT_KINDS = ["app", "agent", "native"] as const;
export type ClientKind = (typeof CLIENT_KINDS)[number];

export interface EnvironmentManifestApp {
  name: string;
  /** The app's registered base URL, which is its audience (`JWT-18`). */
  base_url: string;
}

export interface EnvironmentManifestClient {
  id: string;
  kind: ClientKind;
  /** Exact strings (`JWT-16`). */
  redirect_uris: string[];
}

/**
 * The kernel's registration at its identity provider. The kernel is the
 * provider's sole relying party (`IDN-10`), so an environment holds one.
 */
export interface EnvironmentManifestRelyingParty {
  /** The client id the provider knows the kernel by. An identifier, never a secret. */
  client_id: string;
  /** The kernel's provider callback: one exact string at the `issuer` origin (`JWT-16`). */
  redirect_uri: string;
}

/** The tenant the kernel federates to, or the local sign-in ("The local real stack"), and the kernel's registration there. */
export type EnvironmentIdentityProvider =
  | { kind: "tenant"; tenant: string; relying_party: EnvironmentManifestRelyingParty }
  | { kind: "local_stand_in"; relying_party: EnvironmentManifestRelyingParty };

export interface EnvironmentSeedEntry {
  id: string;
  purpose: string;
  grants: string[];
}

export interface EnvironmentManifestSeed {
  identities: EnvironmentSeedEntry[];
  clients: EnvironmentSeedEntry[];
}

/** A name and the store it is read from, never a value (`SEC-04`). */
export interface EnvironmentManifestSecret {
  name: string;
  store: string;
  rotation?: string | undefined;
}

export interface EnvironmentManifest {
  /** `local` or `production`. The only field that selects behaviour. */
  environment: "local" | "production";
  /** The kernel's issuer URL (`JWT-18`). */
  issuer: string;
  apps: EnvironmentManifestApp[];
  /** The resource identifiers the kernel mints `aud` for (`JWT-16`). */
  resources: string[];
  /** The closed client registrations (`MCP-21`). */
  clients: EnvironmentManifestClient[];
  hostnames: string[];
  identity_provider: EnvironmentIdentityProvider;
  /** Local only (`SEC-20`). */
  seed?: EnvironmentManifestSeed | undefined;
  secrets: EnvironmentManifestSecret[];
}

export const ENVIRONMENT_MANIFEST_FINDINGS = [
  /** The value is not a manifest: a missing, mistyped or unknown field. */
  "shape_invalid",
  /** A URL or hostname that does not parse or is not canonical, holds whitespace, or carries credentials or a fragment. */
  "malformed_address",
  /** An issuer, audience or resource that is not `https` (`MCP-16`). */
  "not_https",
  /** An issuer or base URL that is not exactly `https://host[:port]` (`JWT-18`). */
  "not_origin",
  /** A loopback or private-network address in a production manifest. */
  "production_private_address",
  /** A production hostname as an audience or issuer outside production. */
  "production_hostname_outside_production",
  "wildcard",
  "pattern",
  /** A placeholder that reached boot. */
  "placeholder",
  "duplicate",
  /**
   * A redirect URI that is neither `https`, nor a native client's fixed-port
   * loopback (RFC 8252), nor, in a `local` manifest, a native client's
   * fixed-port `localhost` or an agent client's fixed-port loopback in either
   * form.
   */
  "redirect_uri_not_allowed",
  /** The local sign-in where `environment` is not `local`. */
  "local_sign_in_outside_local",
  /** The kernel's provider callback at an origin other than the `issuer` (`IDN-10`). */
  "relying_party_redirect_not_at_issuer",
  /** A seed where `environment` is not `local` (`SEC-20`). */
  "seed_outside_local",
  /** A seed in a `local` manifest whose identity provider is a tenant (`SEC-20`). */
  "seed_with_tenant",
  /** A departure that names no loopback or private-network entry of the manifest, or carries no deviation. */
  "departure_unmatched",
] as const;
export type EnvironmentManifestFindingName = (typeof ENVIRONMENT_MANIFEST_FINDINGS)[number];

export interface EnvironmentManifestFinding {
  finding: EnvironmentManifestFindingName;
  /** The manifest path, as `clients[0].redirect_uris[1]`. */
  field: string;
  message: string;
}

/**
 * What the check needs from outside the manifest: the production
 * environment's hostnames (`environmentManifestHostnames` of the committed
 * production manifest). Required, so a caller with none says so with `[]`.
 */
export interface EnvironmentManifestContext {
  productionHostnames: readonly string[];
  /** The recorded departures (`contracts/guides/environments.md` "A named, bounded departure"); none when absent. */
  departures?: readonly EnvironmentManifestDeparture[] | undefined;
}

/**
 * One recorded departure: a single loopback or private-network entry a
 * production manifest may carry. It lifts `production_private_address` for
 * the entry at exactly this field holding exactly this string, and no other
 * finding.
 */
export interface EnvironmentManifestDeparture {
  /** The manifest path of the client's redirect URI, as `clients[1].redirect_uris[0]`. */
  field: string;
  /** The entry's exact string. */
  value: string;
  /** Where the deviation is recorded, as `doctrine-local/departures.md: native host loopback redirect`. Never blank or a placeholder. */
  deviation: string;
}

const text = z.string().min(1);

const seedEntrySchema = z.strictObject({
  id: text,
  purpose: text,
  grants: z.array(text),
});

const relyingPartySchema = z.strictObject({ client_id: text, redirect_uri: text });

const manifestSchema = z.strictObject({
  environment: z.enum(["local", "production"]),
  issuer: text,
  apps: z.array(z.strictObject({ name: text, base_url: text })),
  resources: z.array(text),
  clients: z.array(
    z.strictObject({
      id: text,
      kind: z.enum(CLIENT_KINDS),
      redirect_uris: z.array(text),
    }),
  ),
  hostnames: z.array(text).min(1),
  identity_provider: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("tenant"), tenant: text, relying_party: relyingPartySchema }),
    z.strictObject({ kind: z.literal("local_stand_in"), relying_party: relyingPartySchema }),
  ]),
  seed: z
    .strictObject({ identities: z.array(seedEntrySchema), clients: z.array(seedEntrySchema) })
    .optional(),
  secrets: z.array(z.strictObject({ name: text, store: text, rotation: text.optional() })),
});

function fieldPath(path: readonly PropertyKey[]): string {
  let out = "";
  for (const key of path) {
    if (typeof key === "number") out += `[${String(key)}]`;
    else out += out === "" ? String(key) : `.${String(key)}`;
  }
  return out === "" ? "(manifest)" : out;
}

function shapeFindings(issues: readonly z.core.$ZodIssue[]): EnvironmentManifestFinding[] {
  const findings: EnvironmentManifestFinding[] = [];
  for (const issue of issues) {
    if (issue.code === "unrecognized_keys") {
      for (const key of issue.keys) {
        findings.push({
          finding: "shape_invalid",
          field: fieldPath([...issue.path, key]),
          message: "is not a manifest field",
        });
      }
      continue;
    }
    findings.push({
      finding: "shape_invalid",
      field: fieldPath(issue.path),
      // The issue code only: a parser message can quote the value.
      message: `does not match the manifest shape (${issue.code})`,
    });
  }
  return findings;
}

const HOSTNAME = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
/** Names that never resolve on the public internet. */
const PRIVATE_SUFFIXES = ["localhost", "local", "internal", "lan", "home.arpa", "test"];
/** RFC 8252 §7.3: the IP literal with the port the client fixed. */
const NATIVE_LOOPBACK = /^http:\/\/(?:127\.0\.0\.1|\[::1\]):[1-9]\d{0,4}(?:[/?]|$)/;
/**
 * The name `localhost`, as written, with the port the client fixed. A name is
 * resolved by the machine and can resolve off loopback (RFC 8252 §7.3), so it
 * is a native client's redirect in a `local` manifest alone, where the client,
 * the kernel and the resolver are one developer's machine. There an agent
 * client lists either loopback form too: its host opens the callback on the
 * same machine.
 */
const NATIVE_LOCALHOST = /^http:\/\/localhost:[1-9]\d{0,4}(?:[/?]|$)/;
const REDIRECT_RULE =
  "is neither https, nor a native client's 127.0.0.1 or [::1] loopback with an explicit port, nor, in a local manifest, a native client's localhost or an agent client's loopback or localhost, each with an explicit port";
const URL_IPV6_HOST = /^[a-z][a-z0-9+.-]*:\/\/\[[0-9a-f:.]+\]/i;

function isPrivateIpv4(a: number, b: number): boolean {
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    // RFC 6598 shared address space.
    (a === 100 && b >= 64 && b <= 127)
  );
}

/** `host` is lowercase with no brackets, port or trailing dot. */
function isLoopbackOrPrivate(host: string): boolean {
  const v4 = IPV4.exec(host);
  if (v4 !== null) return isPrivateIpv4(Number(v4[1]), Number(v4[2]));
  if (host.includes(":")) {
    if (host === "::" || host === "::1") return true;
    // Unique local `fc00::/7` and link-local `fe80::/10`.
    if (/^f[cd]/.test(host) || /^fe[89ab]/.test(host)) return true;
    // An embedded IPv4 address: IPv4-mapped, IPv4-compatible and NAT64 `64:ff9b::/96`.
    const embedded = /^(?:::ffff:|::|64:ff9b::)([0-9a-f]{1,4}):[0-9a-f]{1,4}$/.exec(host);
    if (embedded !== null) {
      const high = Number.parseInt(embedded[1] ?? "", 16);
      return isPrivateIpv4(high >> 8, high & 0xff);
    }
    return false;
  }
  if (!host.includes(".")) return true;
  return PRIVATE_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
}

function normalizeHost(host: string): string {
  const lower = host.toLowerCase().replace(/\.$/, "");
  return lower.startsWith("[") && lower.endsWith("]") ? lower.slice(1, -1) : lower;
}

function parseUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

/** `<name>`, the template's placeholder form. */
function isPlaceholder(value: string): boolean {
  return value.includes("<") || value.includes(">");
}

/**
 * A hostname the URL parser reads back unchanged. `0x7f.0.0.1` and `127.1`
 * are loopback to a resolver and are not written that way here.
 */
function isCanonicalHostname(value: string): boolean {
  return HOSTNAME.test(value) && parseUrl(`https://${value}`)?.hostname === value;
}

function isPattern(value: string, kind: "url" | "hostname"): boolean {
  if (/[{}$^|()\\]/.test(value)) return true;
  if (kind === "hostname") return /[[\]?]/.test(value) || value.startsWith(".");
  return /[[\]]/.test(value.replace(URL_IPV6_HOST, ""));
}

/** The one kind of entry a departure may name: a client's redirect URI. */
const CLIENT_REDIRECT_FIELD = /^clients\[\d+\]\.redirect_uris\[\d+\]$/;

/**
 * Whether a departure names this entry: a client's redirect URI, the same
 * field and the same string, compared as written, under a deviation that is
 * neither blank nor a placeholder. An issuer, base URL, resource, hostname or
 * the relying party's callback is never departed from. A departure read from untyped configuration is held to the
 * same test, so a mistyped one names nothing.
 */
function departureNames(recorded: EnvironmentManifestDeparture, field: string, entry: string): boolean {
  const candidate: unknown = recorded;
  if (typeof candidate !== "object" || candidate === null) return false;
  const { field: named, value, deviation } = candidate as Record<string, unknown>;
  return (
    CLIENT_REDIRECT_FIELD.test(field) &&
    named === field &&
    value === entry &&
    typeof deviation === "string" &&
    deviation.trim() !== "" &&
    !isPlaceholder(deviation)
  );
}

function everyString(value: unknown, path: PropertyKey[], visit: (text: string, field: string) => void): void {
  if (typeof value === "string") {
    visit(value, fieldPath(path));
  } else if (Array.isArray(value)) {
    value.forEach((item, index) => {
      everyString(item, [...path, index], visit);
    });
  } else if (typeof value === "object" && value !== null) {
    for (const [key, item] of Object.entries(value)) everyString(item, [...path, key], visit);
  }
}

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const item of Object.values(value)) deepFreeze(item);
  }
  return value;
}

type TrustEntryKind = "issuer" | "audience" | "resource" | "redirect" | "hostname";

/**
 * Every finding in the manifest, in field order; empty when it may boot. A
 * manifest that fails the shape returns its shape findings alone, since no
 * other rule can be read off it.
 */
export function validateEnvironmentManifest(
  manifest: unknown,
  context: EnvironmentManifestContext,
): EnvironmentManifestFinding[] {
  return checkEnvironmentManifest(manifest, context).findings;
}

/**
 * The departures the manifest's entries used, in the order given: what a
 * configuration readback shows beside the manifest. Empty for a manifest that
 * fails the shape.
 */
export function acknowledgedEnvironmentDepartures(
  manifest: unknown,
  context: EnvironmentManifestContext,
): EnvironmentManifestDeparture[] {
  return checkEnvironmentManifest(manifest, context).acknowledged;
}

function checkEnvironmentManifest(
  manifest: unknown,
  context: EnvironmentManifestContext,
): { findings: EnvironmentManifestFinding[]; acknowledged: EnvironmentManifestDeparture[] } {
  const parsed = manifestSchema.safeParse(manifest);
  if (!parsed.success) return { findings: shapeFindings(parsed.error.issues), acknowledged: [] };
  const value: EnvironmentManifest = parsed.data;

  const findings: EnvironmentManifestFinding[] = [];
  const add = (finding: EnvironmentManifestFindingName, field: string, message: string): void => {
    findings.push({ finding, field, message });
  };

  const production = value.environment === "production";
  const local = value.environment === "local";
  const productionHostnames = new Set(context.productionHostnames.map(normalizeHost));
  const departures = context.departures ?? [];
  const used = new Set<number>();

  // One finding per defect: an entry that is not a literal is not read further.
  const literal = new Set<string>();
  everyString(value, [], (entry, field) => {
    if (isPlaceholder(entry)) add("placeholder", field, "is a placeholder that reached boot");
    else literal.add(field);
  });

  const trustEntry = (entry: string, field: string, kind: TrustEntryKind, client?: ClientKind): void => {
    if (!literal.has(field)) return;
    if (entry.includes("*")) {
      add("wildcard", field, "is a wildcard; every list is closed and exact-match");
      return;
    }
    if (isPattern(entry, kind === "hostname" ? "hostname" : "url")) {
      add("pattern", field, "is a pattern; every list is closed and exact-match");
      return;
    }

    // A URL parser drops these, so the entry would not be the string it compares as.
    if (/[\s\p{Cc}]/u.test(entry)) {
      add("malformed_address", field, "contains whitespace or a control character");
      return;
    }

    let host: string;
    if (kind === "hostname") {
      if (!isCanonicalHostname(entry)) {
        add("malformed_address", field, "is not a bare lowercase hostname in canonical form");
        return;
      }
      host = entry;
    } else {
      const url = parseUrl(entry);
      if (url === null) {
        add("malformed_address", field, "is not an absolute URL");
        return;
      }
      if (kind === "redirect" && url.protocol !== "https:" && url.protocol !== "http:") {
        add("redirect_uri_not_allowed", field, REDIRECT_RULE);
        return;
      }
      if (url.hostname === "" || url.username !== "" || url.password !== "" || entry.includes("#")) {
        add("malformed_address", field, "is not an absolute URL free of credentials and fragment");
        return;
      }
      host = normalizeHost(url.hostname);

      if (kind === "redirect") {
        const byAddress = NATIVE_LOOPBACK.test(entry);
        const byName = local && NATIVE_LOCALHOST.test(entry);
        const loopback =
          (client === "native" && (byAddress || byName)) || (client === "agent" && local && (byAddress || byName));
        if (url.protocol !== "https:" && !loopback) {
          add("redirect_uri_not_allowed", field, REDIRECT_RULE);
        }
      } else if (url.protocol !== "https:") {
        add("not_https", field, "is not an https URL");
      } else if (kind !== "resource" && url.origin !== entry) {
        add("not_origin", field, "is not exactly https://host[:port], with no path or trailing slash");
      }

      if (!production && kind !== "redirect" && productionHostnames.has(host)) {
        add(
          "production_hostname_outside_production",
          field,
          `names a production hostname in the ${value.environment} manifest`,
        );
      }
    }

    if (production && isLoopbackOrPrivate(host)) {
      const departure = departures.findIndex((recorded) => departureNames(recorded, field, entry));
      if (departure === -1) {
        add("production_private_address", field, "is a loopback or private-network address in a production manifest");
      } else {
        used.add(departure);
      }
    }
  };

  const duplicates = (entries: readonly string[], field: (index: number) => string): void => {
    const seen = new Set<string>();
    entries.forEach((entry, index) => {
      if (seen.has(entry)) add("duplicate", field(index), "repeats an earlier entry of its list");
      seen.add(entry);
    });
  };

  trustEntry(value.issuer, "issuer", "issuer");
  const issuerSound = findings.length === 0 && literal.has("issuer");

  value.apps.forEach((app, index) => {
    trustEntry(app.base_url, `apps[${String(index)}].base_url`, "audience");
  });
  duplicates(
    value.apps.map((app) => app.name),
    (index) => `apps[${String(index)}].name`,
  );
  duplicates(
    value.apps.map((app) => app.base_url),
    (index) => `apps[${String(index)}].base_url`,
  );

  value.resources.forEach((resource, index) => {
    trustEntry(resource, `resources[${String(index)}]`, "resource");
  });
  duplicates(value.resources, (index) => `resources[${String(index)}]`);

  const clientId = (id: string, field: string): void => {
    if (!literal.has(field)) return;
    if (id.includes("*")) add("wildcard", field, "is a wildcard; client registration is closed");
    else if (isPattern(id, "hostname")) add("pattern", field, "is a pattern; client registration is closed");
  };

  value.clients.forEach((client, index) => {
    const base = `clients[${String(index)}]`;
    clientId(client.id, `${base}.id`);
    client.redirect_uris.forEach((uri, at) => {
      trustEntry(uri, `${base}.redirect_uris[${String(at)}]`, "redirect", client.kind);
    });
    duplicates(client.redirect_uris, (at) => `${base}.redirect_uris[${String(at)}]`);
  });
  duplicates(
    value.clients.map((client) => client.id),
    (index) => `clients[${String(index)}].id`,
  );

  value.hostnames.forEach((hostname, index) => {
    trustEntry(hostname, `hostnames[${String(index)}]`, "hostname");
  });
  duplicates(value.hostnames, (index) => `hostnames[${String(index)}]`);

  // The kernel's own registration: a web callback, so `https` in every
  // environment, and the kernel's, so at the issuer.
  const relyingParty = value.identity_provider.relying_party;
  clientId(relyingParty.client_id, "identity_provider.relying_party.client_id");
  const callbackField = "identity_provider.relying_party.redirect_uri";
  const before = findings.length;
  trustEntry(relyingParty.redirect_uri, callbackField, "redirect", "app");
  // Read against the issuer only when both are sound: one finding per defect.
  if (issuerSound && findings.length === before && literal.has(callbackField)) {
    const callback = parseUrl(relyingParty.redirect_uri);
    const issuer = parseUrl(value.issuer);
    if (callback !== null && issuer !== null) {
      if (callback.href !== relyingParty.redirect_uri) {
        add("malformed_address", callbackField, "is not a URL in canonical form, so it is not the string it compares as");
      } else if (callback.origin !== issuer.origin) {
        add(
          "relying_party_redirect_not_at_issuer",
          callbackField,
          "is not at the issuer's origin, so it is not the kernel's callback",
        );
      }
    }
  }

  if (value.identity_provider.kind === "local_stand_in" && !local) {
    add(
      "local_sign_in_outside_local",
      "identity_provider.kind",
      `enables the local sign-in in the ${value.environment} manifest`,
    );
  }

  if (value.seed !== undefined) {
    if (!local) add("seed_outside_local", "seed", `seeds identities in the ${value.environment} manifest`);
    else if (value.identity_provider.kind === "tenant") {
      add("seed_with_tenant", "seed", "seeds identities in a manifest whose identity provider is a tenant");
    }
    duplicates(
      value.seed.identities.map((entry) => entry.id),
      (index) => `seed.identities[${String(index)}].id`,
    );
    duplicates(
      value.seed.clients.map((entry) => entry.id),
      (index) => `seed.clients[${String(index)}].id`,
    );
  }

  duplicates(
    value.secrets.map((secret) => secret.name),
    (index) => `secrets[${String(index)}].name`,
  );

  // A departure nothing used is stale or mistyped: it is removed, never carried.
  departures.forEach((_departure, index) => {
    if (!used.has(index)) {
      add(
        "departure_unmatched",
        `departures[${String(index)}]`,
        "names no loopback or private-network entry of this production manifest by field and exact string, or carries no deviation",
      );
    }
  });

  return { findings, acknowledged: departures.filter((_departure, index) => used.has(index)) };
}

/** The boot refusal: every finding, each naming its field. */
export class EnvironmentManifestRefused extends Error {
  readonly findings: readonly EnvironmentManifestFinding[];

  constructor(findings: readonly EnvironmentManifestFinding[]) {
    super(
      `environment manifest refused (contracts/guides/environments.md "Closed within an environment"):\n${findings
        .map((finding) => `  ${finding.finding} at ${finding.field}: ${finding.message}`)
        .join("\n")}`,
    );
    this.name = "EnvironmentManifestRefused";
    this.findings = findings;
  }
}

/**
 * The boot entry, called before the kernel listens: the validated manifest,
 * deep-frozen, or `EnvironmentManifestRefused`. The caller hands in what the
 * typed configuration accessor read (`SEC-04`); nothing is read here.
 */
export function loadEnvironmentManifest(
  manifest: unknown,
  context: EnvironmentManifestContext,
): Readonly<EnvironmentManifest> {
  const findings = validateEnvironmentManifest(manifest, context);
  if (findings.length > 0) throw new EnvironmentManifestRefused(findings);
  return deepFreeze(manifestSchema.parse(manifest));
}

/**
 * Every hostname a manifest names: its `hostnames` and the hosts of its
 * issuer, base URLs and resources. Over the production manifest this is the
 * `productionHostnames` another environment is checked against. An entry that
 * is not a literal address is left out.
 */
export function environmentManifestHostnames(manifest: EnvironmentManifest): string[] {
  const hosts = new Set<string>();
  for (const hostname of manifest.hostnames) {
    if (isCanonicalHostname(hostname)) hosts.add(hostname);
  }
  const urls = [manifest.issuer, ...manifest.apps.map((app) => app.base_url), ...manifest.resources];
  for (const entry of urls) {
    if (isPlaceholder(entry)) continue;
    const url = parseUrl(entry);
    if (url !== null && url.hostname !== "") hosts.add(normalizeHost(url.hostname));
  }
  return [...hosts];
}
