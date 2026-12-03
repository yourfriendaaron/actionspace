/**
 * The fixture repository scripts/semver-gate.mjs runs on: one published
 * package with peers, migrations, and a publish.yml with its `major=` line.
 * Each case is a branch off main, judged by the gate's exit code and what it
 * prints.
 */

import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
export const GATE = join(ROOT, "scripts", "semver-gate.mjs");
export interface Gate {
  readonly rc: number;
  readonly out: string;
}

export class GateRepo {
  readonly tmp: string;
  readonly dir: string;
  readonly env: NodeJS.ProcessEnv;

  /** A fresh fixture repository with the base commit on main. */
  constructor(prefix: string) {
    this.tmp = mkdtempSync(join(tmpdir(), prefix));
    this.dir = join(this.tmp, "repo");
    this.env = {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    };
    mkdirSync(this.dir);
    this.git("init", "-q", "-b", "main");
    this.git("config", "user.email", "t@example.invalid");
    this.git("config", "user.name", "test");
    this.write(".gitignore", "node_modules\n.worktrees\n");
    this.write(".github/workflows/publish.yml", "jobs:\n  publish:\n    steps:\n      - run: |\n          major=1\n");
    this.write(
      "packages/p/package.json",
      '{ "name": "@fx/p", "version": "0.0.0", "peerDependencies": { "t": "^5.9 || ^6.0", "z": "^4" } }\n',
    );
    this.write("packages/runtime-pg/package.json", '{ "name": "@fx/runtime-pg", "private": true }\n');
    this.write("packages/kernel/migrations/0001_init.sql", "CREATE TABLE t (id int);\n");
    this.write("packages/kernel/migrations/role-split.sql", "GRANT SELECT ON t TO r;\n");
    this.write("packages/runtime-pg/migration-templates/x.sql", "CREATE TABLE __SCHEMA__.x (id int);\n");
    this.commit("base");
  }

  done(): void {
    rmSync(this.tmp, { recursive: true, force: true });
  }

  git(...args: string[]): string {
    return execFileSync("git", args, { cwd: this.dir, env: this.env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  }

  path(file: string): string {
    return join(this.dir, file);
  }

  write(file: string, text: string): void {
    mkdirSync(dirname(this.path(file)), { recursive: true });
    writeFileSync(this.path(file), text);
  }

  read(file: string): string {
    return readFileSync(this.path(file), "utf8");
  }

  /** Rewrites `file` through `change`, and fails when it changes nothing, so a case never runs on a stale edit. */
  edit(file: string, change: (text: string) => string): void {
    const before = this.read(file);
    const after = change(before);
    if (after === before) throw new Error(`the edit to ${file} changed nothing`);
    this.write(file, after);
  }

  /** `git checkout -q -B <name> <from>`. */
  branch(name: string, from = "main"): void {
    this.git("checkout", "-q", "-B", name, from);
  }

  commit(message: string): void {
    this.git("add", "-A");
    this.git("commit", "-qm", message);
  }

  /** The gate against `base`, its stdout and stderr as one text. */
  gate(base = "main", env: NodeJS.ProcessEnv = {}): Gate {
    const r = spawnSync(process.execPath, [GATE, "--base", base], { cwd: this.dir, env: { ...this.env, ...env }, encoding: "utf8" });
    return { rc: r.status ?? 1, out: `${r.stdout}${r.stderr}` };
  }
}
