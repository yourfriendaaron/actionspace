/**
 * scripts/suppressions.mjs, the gate's review of .gitleaks.toml (`WF-18`), on
 * throwaway files; no scan runs. An allowlist block with no review-by date
 * fails naming its line, one whose date has passed fails naming the date, one
 * still ahead passes, and an inline allowlist table is refused.
 */

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const TOOL = fileURLToPath(new URL("../../../../scripts/suppressions.mjs", import.meta.url));
const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Runs the review in a directory holding `.gitleaks.toml` as `text` (none when undefined). */
function run(text: string | undefined, args: readonly string[] = []): { rc: number; out: string } {
  const dir = mkdtempSync(join(tmpdir(), "suppressions-"));
  made.push(dir);
  if (text !== undefined) writeFileSync(join(dir, ".gitleaks.toml"), text);
  const result = spawnSync(process.execPath, [TOOL, ...args], { cwd: dir, encoding: "utf8" });
  return { rc: result.status ?? -1, out: `${result.stdout}${result.stderr}` };
}
const toml = (...lines: string[]): string => `${lines.join("\n")}\n`;
const INLINE = "allowlist is written inline; write it as a dated block";

describe("a dated allowlist block", () => {
  it("with no date fails, naming its line and what to do (WF-18)", () => {
    const { rc, out } = run(toml('title = "t"', "", "[[allowlists]]", 'description = "A fixture value"', "paths = ['^fixture$']"));
    expect(rc).toBe(1);
    expect(out).toContain("line 3: allowlist block has no review-by date");
    expect(out).toContain("delete the block or set a new review-by date");
  });

  it("whose date has passed fails, naming the date", () => {
    const { rc, out } = run(toml("[[allowlists]]", 'description = "A fixture value, review-by: 2000-01-01"'));
    expect(rc).toBe(1);
    expect(out).toContain("line 1: allowlist block expired on 2000-01-01");
  });

  it("in an extended config is refused: [extend] may set only useDefault", () => {
    const { rc, out } = run(toml("[extend]", "useDefault = true", 'path = "more.toml"'));
    expect(rc).toBe(1);
    expect(out).toContain("line 3: [extend] may only set useDefault");
    expect(run(toml("[extend]", "useDefault = true")).rc).toBe(0);
    expect(run(toml('extend.path = "more.toml"')).out).toContain("line 1: [extend] may only set useDefault");
    expect(run(toml('extend = { path = "more.toml" }')).out).toContain("line 1: [extend] may only set useDefault");
    expect(run(toml("extend.useDefault = true")).rc).toBe(0);
  });

  it("whose date is ahead passes", () => {
    expect(run(toml("[[rules]]", 'id = "r"', "[[rules.allowlists]]", '  description = "A fixture value, review-by: 2999-12-31"')).rc).toBe(0);
  });

  it.each(["[allowlist]", '["allowlist"]', '[[ "allowlists" ]]', "[rules . allowlists]", "[['allowlists']]"])("under the header %s, undated, fails", (header) => {
    const { rc, out } = run(toml(header, 'paths = ["^fixture$"]'));
    expect(rc).toBe(1);
    expect(out).toContain("line 1: allowlist block has no review-by date");
  });

  it("is dated by its own description, not a later block's", () => {
    const { rc, out } = run(toml("[[allowlists]]", 'description = "A fixture value"', "[[allowlists]]", 'description = "Another, review-by: 2999-12-31"'));
    expect(rc).toBe(1);
    expect(out).toContain("line 1: allowlist block has no review-by date");
  });
});

describe("an inline allowlist", () => {
  it.each([
    ["a table", toml("[extend]", "useDefault = true", 'allowlist = { paths = ["^fixture$"] }'), 3],
    ["an array under rules", toml("[[rules]]", 'id = "r"', 'allowlists = [{ paths = ["^fixture$"] }]'), 3],
    ["a dotted rules.allowlist", toml('rules.allowlist = { paths = ["^fixture$"] }'), 1],
    ["a quoted key", toml('"allowlist" = { paths = ["^fixture$"] }'), 1],
    ["an array opened on its own line", toml("allowlists = [", '  { paths = ["^fixture$"] },', "]"), 1],
    ["an array opened before a comment", toml("allowlists = [ # a comment", '  { paths = ["^fixture$"] },', "]"), 1],
    ["an array in a CRLF file", 'allowlists = [\r\n  { paths = ["^fixture$"] },\r\n]\r\n', 1],
  ])("written as %s is refused, naming its line (WF-18)", (_what, text, line) => {
    const { rc, out } = run(text);
    expect(rc).toBe(1);
    expect(out).toContain(`line ${String(line)}: ${INLINE}`);
  });
});

describe("the file", () => {
  it("with no allowlist block passes", () => {
    expect(run(toml('title = "t"', "[extend]", "useDefault = true")).rc).toBe(0);
  });

  it("named on the command line is the one read", () => {
    const dir = mkdtempSync(join(tmpdir(), "suppressions-"));
    made.push(dir);
    writeFileSync(join(dir, "other.toml"), toml("[[allowlists]]", 'description = "x, review-by: 2000-01-01"'));
    expect(spawnSync(process.execPath, [TOOL, "other.toml"], { cwd: dir }).status).toBe(1);
  });

  it("missing passes and says so", () => {
    const { rc, out } = run(undefined);
    expect(rc).toBe(0);
    expect(out).toContain("no .gitleaks.toml");
  });

  it("refuses two arguments", () => {
    expect(run(undefined, ["a", "b"]).rc).toBe(2);
  });
});
