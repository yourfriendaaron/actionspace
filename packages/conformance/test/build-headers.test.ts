/**
 * `API-20`, `ERR-14`. The check an app's REST tests call over a captured answer:
 * both build headers on every response, and a caller below the server's level
 * refused `426 client_outdated` naming the server's level. The surface itself
 * is held by `packages/capability/test/build-headers.test.ts`.
 */
import { describe, expect, it } from "vitest";
import { BUILD_HEADER, COMPAT_HEADER, checkBuildHeaders } from "../src/index.js";

const BUILD = { stamp: "9f2c8d1a4b7e.0c3f6a9d2b5e.8c1f4a7d0b3e", compat: 3 };

const answer = (status: number, headers: Record<string, string>) => ({
  status,
  headers: { get: (name: string) => headers[name] ?? null },
});

describe("checkBuildHeaders", () => {
  it("passes an answer naming the build and level", () => {
    const verdict = checkBuildHeaders({
      answer: answer(201, { [BUILD_HEADER]: BUILD.stamp, [COMPAT_HEADER]: "3" }),
      build: BUILD,
    });
    expect(verdict.ok, verdict.report).toBe(true);
  });

  it("refuses a missing build stamp and a missing level", () => {
    const verdict = checkBuildHeaders({ answer: answer(200, {}), build: BUILD });
    expect(verdict.ok).toBe(false);
    expect(verdict.findings.map((finding) => finding.kind).sort()).toEqual(["build_missing", "compat_missing"]);
  });

  it("refuses a stamp and level from another build", () => {
    const verdict = checkBuildHeaders({
      answer: answer(200, { [BUILD_HEADER]: "0".repeat(7), [COMPAT_HEADER]: "2" }),
      build: BUILD,
    });
    expect(verdict.findings.map((finding) => finding.kind).sort()).toEqual(["build_mismatch", "compat_mismatch"]);
  });

  it("refuses an outdated caller that was served instead of refused", () => {
    const verdict = checkBuildHeaders({
      answer: answer(200, { [BUILD_HEADER]: BUILD.stamp, [COMPAT_HEADER]: "3" }),
      build: BUILD,
      clientCompat: "2",
      envelope: { code: "client_outdated", detail: `reload to level ${String(BUILD.compat)}` },
    });
    expect(verdict.ok).toBe(false);
    expect(verdict.findings.map((finding) => finding.kind)).toContain("outdated_status");
  });

  it("refuses a 426 with another code and one that does not name the level", () => {
    const verdict = checkBuildHeaders({
      answer: answer(426, { [BUILD_HEADER]: BUILD.stamp, [COMPAT_HEADER]: "3" }),
      build: BUILD,
      clientCompat: "2",
      envelope: { code: "forbidden", detail: "no" },
    });
    const kinds = verdict.findings.map((finding) => finding.kind);
    expect(kinds).toContain("outdated_code");
    expect(kinds).toContain("outdated_level");
  });

  it("serves a caller without a level and one at the server's level", () => {
    const headers = { [BUILD_HEADER]: BUILD.stamp, [COMPAT_HEADER]: "3" };
    expect(checkBuildHeaders({ answer: answer(200, headers), build: BUILD }).ok).toBe(true);
    expect(checkBuildHeaders({ answer: answer(200, headers), build: BUILD, clientCompat: "3" }).ok).toBe(true);
    expect(checkBuildHeaders({ answer: answer(200, headers), build: BUILD, clientCompat: "3x" }).ok).toBe(true);
  });
});
