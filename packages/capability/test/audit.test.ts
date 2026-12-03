/**
 * The envelope's final shape and its readers (`contracts/audit.md`). The shape
 * is fixed by the first row written (`AUD-02`), so cases test refusals.
 */
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  BUILD_STAMP_PATTERN,
  Indeterminate,
  InternalError,
  ServiceUnavailable,
  assertNoKernelFields,
  assertRegistryDigestMatches,
  auditOutcomeFor,
  buildStamp,
  canonicalize,
  parseBuildStamp,
  sha256Hex,
} from "../src/index.js";
import type { AuditEnvelope } from "../src/index.js";

const REVISION = "9f2c8d1a4b7e0c3f6a9d2b5e8c1f4a7d0b3e6c92";
const LOCK = "4b8e12c0d3f9";
const REGISTRY = "7a1de99c04b2";
const STAMP = `${REVISION}.${LOCK}.${REGISTRY}`;

describe("the build stamp, AUD-06 6c", () => {
  it("reads the three components back", () => {
    expect(parseBuildStamp(STAMP)).toEqual({
      revision: REVISION,
      lock: LOCK,
      registry: REGISTRY,
    });
  });

  it.each([
    ["a release name", "3.4.1"],
    ["a stamp missing the registry component", `${REVISION}.${LOCK}`],
    ["a component that is not hex", `${REVISION}.${LOCK}.ZZZZZZZZZZZZ`],
    ["a component that is uppercase hex", `${REVISION}.${LOCK}.4B8E12C0D3F9`],
    ["a registry component one short", `${REVISION}.${LOCK}.7a1de99c04b`],
    ["a registry component one long", `${REVISION}.${LOCK}.7a1de99c04b23`],
  ])("refuses %s", (_label, value) => {
    expect(parseBuildStamp(value)).toBeUndefined();
    expect(BUILD_STAMP_PATTERN.test(value)).toBe(false);
  });
});

describe("buildStamp, AUD-06 6c's producer", () => {
  const LOCKFILE = "lockfileVersion: '9.0'\n";
  const SNAPSHOT = [{ name: "create_firm", side_effects: ["write"], surfaces: ["rest", "mcp"] }];
  const sha12 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex").slice(0, 12);

  it("stamps the commit, the lockfile's digest and the snapshot's canonical digest", () => {
    const stamp = buildStamp({ revision: REVISION, lockfile: LOCKFILE, snapshot: SNAPSHOT });
    expect(stamp).toMatch(BUILD_STAMP_PATTERN);
    expect(parseBuildStamp(stamp)).toEqual({
      revision: REVISION,
      lock: sha12(LOCKFILE),
      registry: sha12(canonicalize(SNAPSHOT)),
    });
  });

  it("passes the readiness check against the digest the running registry gives, and fails against another", async () => {
    const stamp = buildStamp({ revision: REVISION.slice(0, 7), lockfile: LOCKFILE, snapshot: SNAPSHOT });
    // Key order is the canonical form's, not the snapshot file's.
    const served = await sha256Hex(canonicalize([{ surfaces: ["rest", "mcp"], side_effects: ["write"], name: "create_firm" }]));
    expect(() => assertRegistryDigestMatches({ build_stamp: stamp, registry_digest: served })).not.toThrow();
    const changed = await sha256Hex(canonicalize([{ ...SNAPSHOT[0], surfaces: ["rest"] }]));
    expect(() => assertRegistryDigestMatches({ build_stamp: stamp, registry_digest: changed })).toThrow(/AUD-06c/);
  });

  it("changes when the lockfile changes", () => {
    const a = parseBuildStamp(buildStamp({ revision: REVISION, lockfile: LOCKFILE, snapshot: SNAPSHOT }));
    const b = parseBuildStamp(buildStamp({ revision: REVISION, lockfile: `${LOCKFILE}x`, snapshot: SNAPSHOT }));
    expect(a?.lock).not.toBe(b?.lock);
    expect(a?.registry).toBe(b?.registry);
  });

  it("refuses a revision that names no commit, so no placeholder reaches a row", () => {
    for (const revision of ["", "unknown", "HEAD", "9F2C8D1", "9f2c8d", "9f2c8d1-dirty", "a".repeat(65)]) {
      expect(() => buildStamp({ revision, lockfile: LOCKFILE, snapshot: SNAPSHOT })).toThrow(/AUD-06c/);
    }
  });
});

describe("the readiness check, AUD-06 6c", () => {
  it("throws where the process serves a different registry", () => {
    // A deployment whose every audit row would name a surface it is not serving.
    expect(() =>
      assertRegistryDigestMatches({
        build_stamp: STAMP,
        registry_digest: "0000000000000000000000000000000000000000000000000000000000000000",
      }),
    ).toThrow(/serves 000000000000/);
  });

  it("throws where the stamp is not a stamp at all", () => {
    expect(() =>
      assertRegistryDigestMatches({ build_stamp: "3.4.1", registry_digest: REGISTRY }),
    ).toThrow(/not a build stamp/);
  });
});

describe("the fourth result, AUD-17", () => {
  it("an indeterminate throw is not an error row", () => {
    const outcome = auditOutcomeFor(
      new Indeterminate({ provider: "stripe", idempotency_key: "inv_01:capture:3" }),
    );
    expect(outcome.result).toBe("indeterminate");
    expect(outcome.error_code).toBe("indeterminate");
    // `AUD-08`: an unknown outcome must say whom to ask.
    expect(outcome.external).toEqual({
      provider: "stripe",
      idempotency_key: "inv_01:capture:3",
    });
  });

  it("every other throw is still an error row, with no external", () => {
    const outcome = auditOutcomeFor(new InternalError());
    expect(outcome.result).toBe("error");
    expect(outcome.error_code).toBe("internal_error");
    expect(outcome.external).toBeUndefined();
  });

  it("an unrecognised throw is an error row, never an indeterminate one", () => {
    // Unclassified bugs must not be filed as possibly-committed at a provider.
    const outcome = auditOutcomeFor(new Error("boom"));
    expect(outcome.result).toBe("error");
    expect(outcome.error_code).toBe("internal_error");
  });
});

describe("the two error classes the pipeline was missing", () => {
  it("ServiceUnavailable is 503, not 423", () => {
    // The app cannot read the switch (`AUTHZ-08`'s carve-out); nobody threw it.
    const err = new ServiceUnavailable();
    expect(err.code).toBe("service_unavailable");
    expect(err.status).toBe(503);
  });

  it("Indeterminate is 504 and carries what the audit row requires", () => {
    const err = new Indeterminate({ provider: "postmark", idempotency_key: "msg_9" });
    expect(err.code).toBe("indeterminate");
    expect(err.status).toBe(504);
    expect(err.provider).toBe("postmark");
    expect(err.idempotency_key).toBe("msg_9");
    expect(err.detail).toContain("postmark");
  });
});

/**
 * `AUD-13`: `seq`, `prev_hash` and `hash` are the kernel's chain fields, and an
 * app never sends them. The kernel refuses them too; this guard makes the
 * mistake legible in the sending process (`WF-18`).
 */
describe("assertNoKernelFields, AUD-13", () => {
  const envelope = (): AuditEnvelope => ({
    id: "aud_001",
    ts: "2026-05-08T18:54:00.123Z",
    app: "crm",
    build_stamp: "9f2c8d1a4b7e0c3f6a9d2b5e8c1f4a7d0b3e6c92.4b8e12c0d3f9.7a1de99c04b2",
    action: "crm.create_firm",
    result: "success",
    surface: "rest",
    principal: { sub: "usr_alice", type: "user", jti: "tok_real_01" },
    acting_for: { sub: "usr_alice", type: "user" },
    resource: { type: "crm.firm", id: "frm_01" },
    request: { id: "req_01", correlation_id: "cor_01" },
  });

  it("passes an envelope carrying neither", () => {
    // A guard that refused everything would pass every refusal below.
    expect(() => {
      assertNoKernelFields(envelope());
    }).not.toThrow();
  });

  it.each([
    ["seq", 41],
    ["hash", "0f4c2b8a"],
    // A forged predecessor forks the chain as surely as a forged `hash`.
    ["prev_hash", "1f3a7c02"],
    // `in`, not truthiness: `0` and `""` are still forbidden values.
    ["seq", 0],
    ["prev_hash", ""],
    ["hash", ""],
    // A row read back, spread and resent keeps the keys whatever their values.
    ["hash", undefined],
  ])("refuses %s set to %j, naming the field and the rule", (field, value) => {
    const row = { ...envelope(), [field]: value } as unknown as AuditEnvelope;
    expect(() => {
      assertNoKernelFields(row);
    }).toThrow(new RegExp(`"${field}", which only the kernel assigns \\(AUD-13\\)`));
  });
});
