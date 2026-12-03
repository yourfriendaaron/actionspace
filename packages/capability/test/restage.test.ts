/**
 * `CAP-22`, `DSN-15`: a confirm refused `409 conflict` because only its
 * record's version moved is staged again at the new version, for the person
 * to confirm again; a move in a field the act depends on keeps the conflict.
 */
import { describe, expect, it } from "vitest";
import { restageOnVersionMove } from "../src/index.js";

const CONCURRENCY = { expected_version: "expected_version" } as const;
const STAGED = { id: "evt_1", title: "Board review", starts_at: "2026-11-10T15:00:00Z", attendees: ["a", "b"], updated_at: "2026-11-05T10:00:00Z" };
const INPUT = { event_id: "evt_1", starts_at: "2026-11-11T15:00:00Z", expected_version: "2026-11-05T10:00:00Z" };
const version = (record: { updated_at: string }) => record.updated_at;

describe("restageOnVersionMove", () => {
  it("restages the same input at the current version when only the version moved", () => {
    const current = { ...STAGED, updated_at: "2026-11-05T11:00:00Z" };
    expect(restageOnVersionMove({ concurrency: CONCURRENCY, input: INPUT, staged: STAGED, current, version })).toEqual({
      kind: "restage",
      input: { ...INPUT, expected_version: "2026-11-05T11:00:00Z" },
    });
  });

  it("keeps the conflict when a field the act depends on moved, naming it", () => {
    const current = { ...STAGED, starts_at: "2026-11-10T16:00:00Z", updated_at: "2026-11-05T11:00:00Z" };
    expect(restageOnVersionMove({ concurrency: CONCURRENCY, input: INPUT, staged: STAGED, current, version })).toEqual({ kind: "conflict", moved: ["starts_at"] });
  });

  it("restages over a move in a field the act does not depend on, when it names its fields", () => {
    // An attendee replied: the act reschedules, so only the time and title matter to it.
    const current = { ...STAGED, attendees: ["a", "b", "c"], updated_at: "2026-11-05T11:00:00Z" };
    const verdict = restageOnVersionMove({ concurrency: CONCURRENCY, input: INPUT, staged: STAGED, current, version, fields: ["starts_at", "title"] });
    expect(verdict).toMatchObject({ kind: "restage" });
    expect(restageOnVersionMove({ concurrency: CONCURRENCY, input: INPUT, staged: STAGED, current, version })).toEqual({ kind: "conflict", moved: ["attendees"] });
  });

  it("refuses a capability with no version to move", () => {
    expect(() => restageOnVersionMove({ concurrency: { none: true, reason: "a create" }, input: INPUT, staged: STAGED, current: STAGED, version })).toThrow(/CAP-22/);
    expect(() => restageOnVersionMove({ concurrency: undefined, input: INPUT, staged: STAGED, current: STAGED, version })).toThrow(/CAP-22/);
    expect(() => restageOnVersionMove({ concurrency: { expected_version: "version" }, input: INPUT, staged: STAGED, current: STAGED, version })).toThrow(/carries no "version"/);
  });
});
