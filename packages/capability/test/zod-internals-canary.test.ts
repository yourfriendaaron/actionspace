/**
 * The canary over the Zod internals the schema walkers read. `define()`'s
 * bounds (`SEC-23`) and the list-filter reader (`API-12`) walk `_zod.def`
 * directly: a string's or array's `.max()`/`.length()`, a set's `.max()`/
 * `.size()`, the `.optional()`/`.default()` wrappers, a pipe's transform, a
 * record's key and value schemas. A Zod upgrade that moves any of them must
 * fail here, loudly, before it ships as a silent gap in the walkers.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { KEY_KINDS, Registry, givenKey, givenRecord, keyFilter, readListFilters } from "../src/index.js";
import { descriptor } from "./helpers.js";

const reg = () => new Registry();

/** `define()` over one input field, and what it said. */
function defines(field: z.ZodType) {
  return () => reg().define(descriptor({ input: z.strictObject({ field }) }));
}

describe("the registry's walker: the bounds it must still see (SEC-23)", () => {
  it("takes .max() and .length() as a string's bound, and refuses the bare string", () => {
    expect(defines(z.string().max(5))).not.toThrow();
    expect(defines(z.string().length(5))).not.toThrow();
    expect(defines(z.string())).toThrow(/a string unbounded at field: .*SEC-23/);
  });

  it("takes .max() and .length() as an array's bound, and refuses the bare array", () => {
    expect(defines(z.array(z.string().max(5)).max(3))).not.toThrow();
    expect(defines(z.array(z.string().max(5)).length(3))).not.toThrow();
    expect(defines(z.array(z.string().max(5)))).toThrow(/an array unbounded at field: .*SEC-23/);
  });

  it("takes .max() and .size() as a set's bound, and refuses the bare set", () => {
    // A bounded set passes the walker and is refused only because no surface projects a set as JSON Schema.
    for (const set of [z.set(z.string().max(5)).max(3), z.set(z.string().max(5)).size(3)]) {
      expect(defines(set)).toThrow(/must convert to JSON Schema.*CAP-06/);
    }
    expect(defines(z.set(z.string().max(5)))).toThrow(/a set unbounded at field: .*SEC-23/);
  });

  it("reads through .optional(), .default() and a pipe to the schema inside", () => {
    expect(defines(z.string().max(5).optional())).not.toThrow();
    expect(defines(z.string().max(5).default("x"))).not.toThrow();
    expect(defines(z.string().max(5).pipe(z.coerce.number()))).not.toThrow();
    for (const wrapper of [z.string().optional(), z.string().default("x"), z.string().pipe(z.coerce.number())]) {
      expect(defines(wrapper), String(wrapper)).toThrow(/a string unbounded at field: .*SEC-23/);
    }
  });

  it("walks a record's key and value schemas", () => {
    expect(defines(z.record(z.string().max(20), z.number()))).not.toThrow();
    expect(defines(z.record(z.string(), z.number()))).toThrow(/a string unbounded at field: .*SEC-23/);
    expect(defines(z.record(z.string().max(20), z.string()))).toThrow(/a string unbounded at field: .*SEC-23/);
  });
});

describe("the filters walker: the marks it must still find (API-12)", () => {
  /** A paging input with one field the walker reads. */
  const paging = (field: z.ZodType) =>
    z.strictObject({ page: z.number().int().min(1), page_size: z.number().int().min(1), field });

  it("reads a key-kind filter through .optional() and .default(), as the optional filter it is", () => {
    expect(readListFilters(paging(keyFilter(KEY_KINDS.city)))).toMatchObject({
      key_filters: [{ field: "field", key_kind: "city", required: false }],
    });
    // The value is never parsed here; the wrapper's shape is what is pinned.
    expect(readListFilters(paging(keyFilter(KEY_KINDS.city).default("PTLIS")))).toMatchObject({
      key_filters: [{ field: "field", key_kind: "city", required: false }],
    });
  });

  it("reads the mark a pipe's transform holds: a given record, a given shared key", () => {
    expect(readListFilters(paging(givenRecord("crm.firm")))).toMatchObject({
      link: { given: "record", field: "field", resource_type: "crm.firm" },
    });
    expect(readListFilters(paging(givenKey(KEY_KINDS.city)))).toMatchObject({
      link: { given: "shared_key", field: "field", key_kind: "city" },
    });
  });

  it("flags a mark nested below the top level, outside an object, or behind a wrapper that answers a refused value", () => {
    expect(readListFilters(paging(z.array(keyFilter(KEY_KINDS.city)))).problems).toMatchObject([
      /"field" nests a key-kind filter or a given record below the input's top level/,
    ]);
    expect(readListFilters(z.array(keyFilter(KEY_KINDS.city))).problems).toMatchObject([
      /a key-kind filter or a given record stands outside an object's fields/,
    ]);
    expect(readListFilters(paging(keyFilter(KEY_KINDS.city).nullable())).problems).toMatchObject([
      /"field" wraps a key-kind filter or a given record in \.nullable\(\)/,
    ]);
  });
});
