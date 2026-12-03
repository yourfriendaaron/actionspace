/**
 * scripts/model-probe.mjs, the model probe runner (`WF-25`), in a throwaway
 * git repository with stand-in `sops` and `pnpm` on PATH: `sops` prints a
 * sentinel key, and `pnpm` records what it got outside the repository and
 * prints the key on stdout and stderr. No network, no install, no model.
 * Each refusal exits 2 and runs nothing.
 */

import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const PROBE = fileURLToPath(new URL("../../../../scripts/model-probe.mjs", import.meta.url));
const SENTINEL = "sk-probe-sentinel-0123456789";

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Fixture {
  repo: string;
  log: string;
  run: (args: readonly string[], env?: Record<string, string>) => { rc: number; out: string };
  calls: () => string[];
}

/** A repository with probe files, and stand-ins whose behaviour the environment sets. */
function fixture(): Fixture {
  const top = mkdtempSync(join(tmpdir(), "model-probe-"));
  made.push(top);
  const repo = join(top, "repo");
  const bin = join(top, "bin");
  const log = join(top, "log");
  for (const dir of [repo, bin, log, join(repo, "test/live"), join(repo, "test/other")]) mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q", repo]);
  writeFileSync(join(repo, "test/live/a.test.ts"), "// reads MODEL_API_KEY\n");
  writeFileSync(join(repo, "test/live/b.test.ts"), "// reads MODEL_API_KEY\n");
  writeFileSync(join(repo, "test/live/d.test.mjs"), "// reads MODEL_API_KEY\n");
  writeFileSync(join(repo, "test/live/ungated.test.ts"), "// reads nothing\n");
  writeFileSync(join(repo, "test/live/helper.ts"), "// reads MODEL_API_KEY\n");
  writeFileSync(join(repo, "test/other/c.test.ts"), "// reads MODEL_API_KEY\n");
  symlinkSync("a.test.ts", join(repo, "test/live/link.test.ts"));
  const stub = (name: string, body: string): void => {
    writeFileSync(join(bin, name), `#!${process.execPath}\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  stub("sops", 'process.stdout.write(process.env.STUB_KEY ?? "");');
  stub(
    "pnpm",
    [
      'const { appendFileSync, writeFileSync } = require("node:fs");',
      'const log = process.env.STUB_LOG;',
      'const args = process.argv.slice(2);',
      'if (args[1] === "tsc") { appendFileSync(`${log}/tsc`, `${process.env.MODEL_API_KEY ?? ""}\\n`); process.exit(0); }',
      'appendFileSync(`${log}/calls`, `${args.slice(5).join(" ")}\\n`);',
      'writeFileSync(`${log}/got`, process.env.MODEL_API_KEY ?? "");',
      'process.stdout.write(`out ${process.env.MODEL_API_KEY} done\\n`);',
      'process.stderr.write(`err ${process.env.MODEL_API_KEY} done`);',
      'process.exit(Number(process.env.STUB_EXIT ?? "0"));',
    ].join("\n"),
  );
  const run = (args: readonly string[], env: Record<string, string> = {}): { rc: number; out: string } => {
    const result = spawnSync(process.execPath, [PROBE, ...args], {
      cwd: repo,
      encoding: "utf8",
      env: { HOME: process.env.HOME ?? "", PATH: `${bin}:${process.env.PATH ?? ""}`, STUB_LOG: log, STUB_KEY: `${SENTINEL}\n`, CLAUDE_CODE_SESSION_ID: "s1", ...env },
    });
    return { rc: result.status ?? -1, out: `${result.stdout}${result.stderr}` };
  };
  const calls = (): string[] => (existsSync(join(log, "calls")) ? readFileSync(join(log, "calls"), "utf8").split("\n").filter(Boolean) : []);
  return { repo, log, run, calls };
}

describe("model-probe refuses a file outside the tier before the key is read", () => {
  it.each([
    ["a file outside the directory", ["test/other/c.test.ts"]],
    ["a non-test file", ["test/live/helper.ts"]],
    ["a symlink", ["test/live/link.test.ts"]],
    ["a file not naming the key variable", ["test/live/ungated.test.ts"]],
    ["a .test.mjs file, which the test-probe project does not run", ["test/live/d.test.mjs"]],
    ["a missing file", ["test/live/none.test.ts"]],
    ["an unknown option", ["--force", "test/live/a.test.ts"]],
    ["no file", []],
    ["--cap not first", ["test/live/a.test.ts", "--cap", "9"]],
    ["--cap 0", ["--cap", "0", "test/live/a.test.ts"]],
    ["--cap with a non-number", ["--cap", "x", "test/live/a.test.ts"]],
  ])("%s", (_what, args) => {
    const f = fixture();
    const { rc } = f.run(args);
    expect(rc).toBe(2);
    expect(f.calls()).toEqual([]);
  });

  it("names its rule for a file outside the directory", () => {
    const { out } = fixture().run(["test/other/c.test.ts"]);
    expect(out).toContain("directly under test/live/ (WF-25)");
  });

  it("names its rule for a file the tier's project does not run", () => {
    expect(fixture().run(["test/live/d.test.mjs"]).out).toContain("a model probe is a *.test.ts file");
  });
});

describe("model-probe refuses a key it cannot redact", () => {
  it.each([
    ["a short key", "short\n"],
    ["an empty key", ""],
    ["a multi-line key", `${SENTINEL}\nsecond-line-of-key\n`],
  ])("%s", (_what, key) => {
    const f = fixture();
    const { rc, out } = f.run(["test/live/a.test.ts"], { STUB_KEY: key });
    expect(rc).toBe(2);
    expect(f.calls()).toEqual([]);
    expect(out).not.toContain("run 1-1");
  });

  it("names why a multi-line key is refused", () => {
    expect(fixture().run(["test/live/a.test.ts"], { STUB_KEY: `${SENTINEL}\nmore-key-text\n` }).out).toContain("more than one line");
  });
});

describe("the key reaches the one child and never the output", () => {
  it("runs a probe file with the key in its environment alone", () => {
    const f = fixture();
    const { rc, out } = f.run(["test/live/a.test.ts"]);
    expect(rc).toBe(0);
    // A probe's console lines are its run record: vitest's agent reporter drops them on a pass unless told not to.
    expect(f.calls()).toEqual(["--silent=false test/live/a.test.ts"]);
    expect(readFileSync(join(f.log, "got"), "utf8")).toBe(SENTINEL);
    // The build step before the run gets no key.
    expect(readFileSync(join(f.log, "tsc"), "utf8")).toBe("\n");
    expect(out).not.toContain(SENTINEL);
    expect(out).toContain("out <redacted> done");
    expect(out).toContain("err <redacted> done");
    expect(out).toContain("model-probe: run 1-1 of 5 (session s1, ");
    const leaked = (dir: string): string[] =>
      readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile() && readFileSync(join(entry.parentPath, entry.name), "utf8").includes(SENTINEL))
        .map((entry) => join(entry.parentPath, entry.name));
    expect(leaked(f.repo)).toEqual([]);
  });

  it("returns the child's exit status", () => {
    expect(fixture().run(["test/live/a.test.ts"], { STUB_EXIT: "7" }).rc).toBe(7);
  });
});

describe("the per-session cap", () => {
  it("allows five runs, refuses the sixth, and --cap raises it for one command", () => {
    const f = fixture();
    for (let i = 0; i < 5; i += 1) expect(f.run(["test/live/a.test.ts"]).rc).toBe(0);
    const sixth = f.run(["test/live/a.test.ts"]);
    expect(sixth.rc).toBe(2);
    expect(sixth.out).toContain("director's call");
    expect(f.calls()).toHaveLength(5);
    expect(f.run(["--cap", "6", "test/live/a.test.ts"]).rc).toBe(0);
    expect(f.run(["test/live/a.test.ts"]).rc).toBe(2);
  });

  it("counts each file of a command and refuses files past the cap together", () => {
    const f = fixture();
    const two = f.run(["test/live/a.test.ts", "test/live/b.test.ts"]);
    expect(two.rc).toBe(0);
    expect(two.out).toContain("run 1-2 of 5");
    expect(f.run(["test/live/a.test.ts", "test/live/b.test.ts", "test/live/a.test.ts", "test/live/b.test.ts"]).rc).toBe(2);
    expect(f.calls()).toHaveLength(1);
  });

  it("keys the count on the owner process, so a changed session name keeps it", () => {
    const f = fixture();
    expect(f.run(["test/live/a.test.ts"]).out).toContain("run 1-1 of 5");
    const again = f.run(["test/live/a.test.ts"], { CLAUDE_CODE_SESSION_ID: "ab/../c d" });
    expect(again.out).toContain("run 2-2 of 5");
    expect(again.out).toContain("(session ab/../c d, ");
    expect(again.out).toContain("pid ");
  });
});
