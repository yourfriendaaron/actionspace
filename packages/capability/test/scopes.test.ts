/**
 * The generic scope derivation (`contracts/jwt-claims.md` "Scope naming"),
 * over a synthetic vocabulary since scope names are the adopter's. A group's
 * values come back whole; an unknown prefix derives nothing.
 */
import { describe, expect, it } from "vitest";
import { scopesForApp } from "../src/index.js";

const VOCABULARY = {
  ALPHA: {
    READ: "alpha:read",
    THING_WRITE: "alpha:thing.write",
  },
  BETA: {
    READ: "beta:read",
    THING_SEND: "beta:thing.send",
  },
} as const;

describe("scopesForApp", () => {
  it("returns every scope of the selected group and nothing else", () => {
    expect(scopesForApp(VOCABULARY, "alpha")).toEqual(["alpha:read", "alpha:thing.write"]);
    expect(scopesForApp(VOCABULARY, "beta")).toEqual(["beta:read", "beta:thing.send"]);
  });

  it("derives nothing for a prefix with no group rather than guessing one", () => {
    expect(scopesForApp(VOCABULARY, "gamma")).toEqual([]);
    expect(scopesForApp({}, "alpha")).toEqual([]);
  });

  it("is callable with a plain record, so a vocabulary need not be `as const`", () => {
    const groups: Record<string, Record<string, string>> = { ALPHA: { READ: "alpha:read" } };
    expect(scopesForApp(groups, "alpha")).toEqual(["alpha:read"]);
  });
});
