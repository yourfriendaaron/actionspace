/** The hand-rolled glob matcher (`WF-08`): `**` swallows whole segments only. */

import { describe, expect, it } from "vitest";
import { globToRegExp, matchesAny } from "../../src/eslint/paths.js";

describe("globToRegExp", () => {
  it.each([
    ["**/ui/**", "ui/a.tsx"],
    ["**/ui/**", "/repo/apps/ui/a.tsx"],
    ["**/src/**", "/repo/src/x.ts"],
    ["**/src/**", "src/x.ts"],
    ["src/**/test/**", "src/a/b/test/x.ts"],
    ["src/**/test/**", "src/test/x.ts"],
  ])("%s matches %s", (glob, path) => {
    expect(matchesAny(path, [glob])).toBe(true);
  });

  it.each([
    // A `**` before a literal matches whole directories, so a segment that
    // merely ends in the literal is not one.
    ["**/src/**", "/repo/docs-src/x.ts"],
    ["**/test/**", "/repo/latest/x.ts"],
    ["**/test/live/env.ts", "/repo/latest/live/env.ts"],
    ["src/**/test/**", "src/latest/x.ts"],
  ])("%s does not match %s", (glob, path) => {
    expect(matchesAny(path, [glob])).toBe(false);
  });

  it("suffix-matches a pattern an absolute filename outgrows", () => {
    expect(globToRegExp("src/*.ts").test("src/a.ts")).toBe(true);
    expect(matchesAny("/repo/packages/x/src/a.ts", ["src/*.ts"])).toBe(true);
  });
});
