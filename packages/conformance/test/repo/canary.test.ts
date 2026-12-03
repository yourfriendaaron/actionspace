/**
 * scripts/canary.mjs, the release adopter run, on its red path: the green
 * path is the CI step over the real tree, and what it does not prove is that
 * a tier that fails ends the run. In a throwaway repository with a stand-in
 * `pnpm` on PATH that refuses to pack, the first tier that runs a command
 * fails: the run exits 1, names the tier and the command's status, prints the
 * command's own output, runs nothing past the failed tier and removes its
 * work directory. CANARY_TMPDIR, the run's own environment hook, keeps that
 * work directory inside the fixture; --no-build skips the one tier that would
 * build this repository. No network, no install, no pack.
 */

import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const CANARY = fileURLToPath(new URL("../../../../scripts/canary.mjs", import.meta.url));

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/**
 * A repository with one packable package and a `pnpm` on PATH that exits 3,
 * so the canary's pack tier meets a tier command that fails, and the run's
 * work directory lands under the fixture.
 */
function refusingPack(): { work: string; run: () => { rc: number; out: string } } {
  const top = mkdtempSync(join(tmpdir(), "canary-red-"));
  made.push(top);
  const repo = join(top, "repo");
  const bin = join(top, "bin");
  const work = join(top, "canary-work");
  mkdirSync(join(repo, "scripts"), { recursive: true });
  mkdirSync(join(repo, "packages", "one"), { recursive: true });
  mkdirSync(bin, { recursive: true });
  cpSync(CANARY, join(repo, "scripts", "canary.mjs"));
  writeFileSync(join(repo, "packages", "one", "package.json"), '{ "name": "@yourfriendaaron/one", "version": "0.0.0" }\n');
  writeFileSync(join(bin, "pnpm"), `#!${process.execPath}\nprocess.stderr.write("stub: this pack is refused\\n");\nprocess.exit(3);\n`);
  chmodSync(join(bin, "pnpm"), 0o755);
  return {
    work,
    run: () => {
      const result = spawnSync(process.execPath, ["scripts/canary.mjs", "--no-build"], {
        cwd: repo,
        encoding: "utf8",
        env: { HOME: process.env.HOME ?? "", PATH: `${bin}:${process.env.PATH ?? ""}`, CANARY_TMPDIR: work },
      });
      return { rc: result.status ?? -1, out: `${result.stdout}${result.stderr}` };
    },
  };
}

describe("the canary goes red", () => {
  it("a tier command that exits non-zero fails the run with exit 1, naming the tier", () => {
    const f = refusingPack();
    const { rc, out } = f.run();
    expect(rc).toBe(1);
    expect(out).toContain("canary: pack failed:");
    expect(out).toContain("exited 3");
    // The failed command's own output is shown, as the adopter's pack lists what it packs.
    expect(out).toContain("stub: this pack is refused");
    // No tier ran past the failure and nothing reported a pass.
    expect(out).not.toContain("canary: passed:");
    // The run removed its work directory on the way out.
    expect(readdirSync(f.work)).toEqual([]);
  });
});
