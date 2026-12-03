/**
 * The public producer of an `AUD-16` digest (`contracts/audit.md`): names and
 * hashes, never values, because the audit log has no delete path. Hashes are
 * SHA-256 over `API-13`'s canonical serialization, and every refusal names a
 * parameter or field, never a value.
 */
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { auditStateDigest } from "../src/index.js";
import type { AuditStateDigestInput } from "../src/index.js";
import { canonicalize } from "../src/canonical.js";

const CANARY = "CANARY-9f3c-secret";

/** Lowercase-hex SHA-256, the authority the contract names. */
const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

/** Run a call expected to refuse and hand back the message it disclosed. */
async function refusalMessage(input: AuditStateDigestInput): Promise<string> {
  let message: string | undefined;
  try {
    await auditStateDigest(input);
  } catch (err) {
    message = String((err as Error).message);
  }
  if (message === undefined) throw new Error("auditStateDigest resolved where a refusal was expected");
  return message;
}

/** The contract's own worked example, whose hashes are the authority here. */
const NORTHWIND = {
  record: { name: "Northwind Capital", country: "US" },
  fields: ["name", "country"],
  version: "2026-05-08T18:54:00.123Z",
} as const;

describe("AUD-16, the digest carries names and hashes", () => {
  it("matches the contract's worked after block", async () => {
    const result = await auditStateDigest(NORTHWIND);
    expect(result.fields.name).toBe(
      "05d8959c085b0107ed669f7669ec07c82004d6fe6039ec44dcae4a7f295790fc",
    );
    expect(result.fields.country).toBe(
      "b5e86cefc9cfb8c972b2ede02131e8a270e7fbc4216e7be80bf800aea5de029b",
    );
    expect(result.version).toBe("2026-05-08T18:54:00.123Z");
  });

  it("treats an explicit undefined version as omitted", async () => {
    // The runtime must not emit `version: undefined` (`exactOptionalPropertyTypes`).
    const input: AuditStateDigestInput = {
      record: { name: "N" },
      fields: ["name"],
      version: undefined as unknown as string,
    };
    const result = await auditStateDigest(input);
    expect(Object.keys(result)).toEqual(["fields"]);
  });
});

describe("API-13, one canonicalizer and one SHA-256 path", () => {
  const supported: readonly unknown[] = [
    "a string",
    42,
    0,
    -1.5,
    true,
    false,
    null,
    10n,
    new Date("2026-05-08T18:54:00.123Z"),
    [1, "two", null, false],
    { b: 1, a: { c: [true, 2n], d: "x" } },
  ];

  it("strict and lenient agree on every supported value", () => {
    for (const value of supported) {
      expect(canonicalize(value, { strict: true })).toBe(canonicalize(value));
    }
  });

  it("hashes exactly SHA-256 over the canonical serialization", async () => {
    for (const value of supported) {
      const result = await auditStateDigest({ record: { v: value }, fields: ["v"] });
      expect(result.fields.v).toBe(sha256(canonicalize(value)));
    }
  });

  it("treats a nested undefined asymmetrically, which is the point", async () => {
    // Lenient: an absent field and an explicit undefined are one intent.
    expect(canonicalize({ a: 1, gone: undefined })).toBe(canonicalize({ a: 1 }));
    // Strict refuses it: a digest of `null` is not a digest of a present value.
    const message = await refusalMessage({
      record: { o: { a: 1, gone: undefined }, secret: CANARY },
      fields: ["o"],
    });
    expect(message).toContain("o");
    expect(message).not.toContain(CANARY);
  });

  it("refuses a shared acyclic alias in both modes without disclosing it", () => {
    // One visit-set refuses any repeated reference, aliases included: it bounds the walk and preserves API-13's hashes.
    const shared: Record<string, unknown> = { secret: CANARY };
    const value = { first: shared, second: shared };
    for (const options of [undefined, { strict: true }] as const) {
      let message: string | undefined;
      try {
        canonicalize(value, options);
      } catch (err) {
        message = String((err as Error).message);
      }
      expect(message).toBeDefined();
      expect(message).toMatch(/repeated or cyclic reference/);
      expect(message).not.toContain(CANARY);
    }
  });
});

describe("canonicalization is key-order independent", () => {
  it("gives one hash to a nested object however its keys are ordered", async () => {
    const first = await auditStateDigest({
      record: { o: { outer: 1, nested: { b: [1, 2], a: "x" } } },
      fields: ["o"],
    });
    const second = await auditStateDigest({
      record: { o: { nested: { a: "x", b: [1, 2] }, outer: 1 } },
      fields: ["o"],
    });
    expect(second.fields.o).toBe(first.fields.o);
  });

  it("gives a different hash when an array is reordered", async () => {
    const first = await auditStateDigest({ record: { list: [1, 2] }, fields: ["list"] });
    const second = await auditStateDigest({ record: { list: [2, 1] }, fields: ["list"] });
    expect(second.fields.list).not.toBe(first.fields.list);
  });
});

describe("selection holds and no content leaks", () => {
  const record = {
    name: "Northwind Capital",
    country: "US",
    ssn: "078-05-1120",
    secret: "hunter2",
    card: "4111111111111111",
  };

  it("hashes only the named fields and emits no value", async () => {
    const result = await auditStateDigest({ record, fields: ["name", "ssn"] });
    expect(Object.keys(result.fields)).toEqual(["name", "ssn"]);
    const serialized = JSON.stringify(result);
    for (const raw of Object.values(record)) {
      expect(serialized).not.toContain(raw);
    }
    for (const hash of Object.values(result.fields)) {
      expect(hash).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(Object.keys(result)).toEqual(["fields"]);
  });

  it("adds version as its own key when one was supplied", async () => {
    const result = await auditStateDigest({
      record,
      fields: ["name"],
      version: "2026-05-08T18:54:00.123Z",
    });
    expect(Object.keys(result)).toEqual(["fields", "version"]);
    expect(JSON.stringify(result)).not.toContain(record.secret);
  });

  it("digests a field literally named __proto__ without corrupting the accumulator", async () => {
    // `JSON.parse` makes an OWN `__proto__` key; an object literal sets the prototype.
    const record = JSON.parse('{"__proto__": "x"}') as Record<string, unknown>;
    const result = await auditStateDigest({ record, fields: ["__proto__"] });
    expect(Object.keys(result.fields)).toEqual(["__proto__"]);
    expect(result.fields.__proto__).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("before and after", () => {
  const before = {
    record: { name: "Northwind Capital", country: "US" },
    fields: ["name", "country"],
    version: "2026-05-08T18:54:00.123Z",
  } as const;
  const after = {
    record: { name: "Northwind Holdings", country: "US" },
    fields: ["name", "country"],
    version: "2026-05-09T09:00:00.000Z",
  } as const;

  it("produces two content-free, deterministic, different digests", async () => {
    const beforeDigest = await auditStateDigest(before);
    const afterDigest = await auditStateDigest(after);
    expect(afterDigest).not.toEqual(beforeDigest);
    expect(await auditStateDigest(before)).toEqual(beforeDigest);
    expect(await auditStateDigest(after)).toEqual(afterDigest);
    for (const raw of ["Northwind Capital", "Northwind Holdings"]) {
      expect(JSON.stringify(beforeDigest)).not.toContain(raw);
      expect(JSON.stringify(afterDigest)).not.toContain(raw);
    }
  });
});

const throwing = (what: string) => (): never => {
  throw new Error(`${what} failed with ${CANARY}`);
};

/** One input per refusal branch, what the message must name, and what it must not print beyond the canary. */
const REFUSALS: [string, () => unknown, (string | RegExp)[], string[]][] = [
  ["a named field the record does not own", () => ({ record: { secret: CANARY }, fields: ["missing"] }), ["missing"], []],
  ["a named field whose value is undefined", () => ({ record: { secret: CANARY, gone: undefined }, fields: ["gone"] }), ["gone"], []],
  ["an empty field list", () => ({ record: { name: CANARY }, fields: [] }), [/at least one/], []],
  ["a non-array fields", () => ({ record: { name: CANARY }, fields: "name" }), [/array of field names/], []],
  ["a duplicate field name", () => ({ record: { name: CANARY }, fields: ["name", "name"] }), ["name"], []],
  ["a non-string entry, without stringifying it", () => ({ record: { name: CANARY }, fields: [{ toString: (): string => CANARY }] }), [/field name must be a string/], []],
  ["a function whose body holds the canary", () => ({ record: { fn: (): string => "CANARY-9f3c-secret", secret: CANARY }, fields: ["fn"] }), ["fn"], []],
  ["a symbol value, without printing its description", () => ({ record: { sym: Symbol(CANARY), secret: CANARY }, fields: ["sym"] }), ["sym", /cannot be digested/], []],
  ...[Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY].map((value): [string, () => unknown, (string | RegExp)[], string[]] => [
    `a non-finite number (${String(value)})`,
    () => ({ record: { n: value, secret: CANARY }, fields: ["n"] }),
    [],
    ["NaN", "Infinity"],
  ]),
  [
    "a cyclic object rather than hanging",
    () => {
      const cyclic: Record<string, unknown> = { secret: CANARY };
      cyclic["self"] = cyclic;
      return { record: cyclic, fields: ["self"] };
    },
    ["self"],
    [],
  ],
  ["a non-plain object (Map)", () => ({ record: { map: new Map([["secret", CANARY]]), secret: CANARY }, fields: ["map"] }), ["map", /cannot be digested/], []],
  [
    "a class instance",
    () => {
      class Holder {
        readonly secret = CANARY;
      }
      return { record: { holder: new Holder(), secret: CANARY }, fields: ["holder"] };
    },
    ["holder", /cannot be digested/],
    [],
  ],
  ["an invalid Date, whose serialization cannot be produced", () => ({ record: { when: new Date(Number.NaN), secret: CANARY }, fields: ["when"] }), ["when"], ["Invalid Date"]],
  ...[null, [CANARY], CANARY, 42, true].map((record): [string, () => unknown, (string | RegExp)[], string[]] => [
    `a record that is ${JSON.stringify(record)}`,
    () => ({ record, fields: ["name"] }),
    [/record/],
    [],
  ]),
  ["an empty field name", () => ({ record: { name: CANARY }, fields: [""] }), [/non-empty/], []],
  [
    "a throwing own getter, without disclosing its message",
    () => ({
      record: Object.defineProperty({}, "token", { get: throwing("refresh"), enumerable: true }),
      fields: ["token"],
    }),
    ["token"],
    [],
  ],
  [
    "a Proxy whose own-property trap throws",
    () => ({ record: new Proxy({ token: "x" }, { getOwnPropertyDescriptor: throwing("trap") }), fields: ["token"] }),
    ["token"],
    [],
  ],
  ["a throwing record getter on the input wrapper", () => Object.defineProperty({ fields: ["name"] }, "record", { get: throwing("wrapper read") }), [/input could not be read/], []],
  ["a throwing fields getter on the input wrapper", () => Object.defineProperty({ record: { name: CANARY } }, "fields", { get: throwing("wrapper read") }), [/input could not be read/], []],
  [
    "a throwing version getter on the input wrapper",
    () => Object.defineProperty({ record: { name: CANARY }, fields: ["name"] }, "version", { get: throwing("wrapper read") }),
    [/input could not be read/],
    [],
  ],
  [
    "a throwing fields index getter",
    () => ({ record: { name: CANARY }, fields: Object.defineProperty(["name"], 0, { get: throwing("fields read"), configurable: true }) }),
    [/fields could not be read/],
    [],
  ],
  ...[null, CANARY, 42, true].map((value): [string, () => unknown, (string | RegExp)[], string[]] => [
    `an input that is ${JSON.stringify(value)}`,
    () => value,
    [/input must be an object/],
    [],
  ]),
  ["an empty version", () => ({ record: { name: CANARY }, fields: ["name"], version: "" }), [/version/], []],
  ["a numeric version, without echoing it", () => ({ record: { name: CANARY }, fields: ["name"], version: 987654321 }), [/version/], ["987654321"]],
];

describe("refusals name a parameter or field, never a value", () => {
  it.each(REFUSALS)("refuses %s", async (_label, input, names, hidden) => {
    const message = await refusalMessage(input() as AuditStateDigestInput);
    expect(message).not.toContain(CANARY);
    for (const name of names) {
      if (typeof name === "string") expect(message).toContain(name);
      else expect(message).toMatch(name);
    }
    for (const value of hidden) expect(message).not.toContain(value);
  });
});
