/**
 * A throwaway git repository for the upgrade-manifest fixture suites: the bin
 * copied into a contracts package of its own, no install, and an environment
 * that carries nothing the caller exported but where the machine keeps
 * things.
 */

import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const BIN_SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "upgrade-manifest.mjs");

/** PATH, HOME and TMPDIR only, with git's own config shut out; build's default `npm pack` finds nothing offline. */
export const ENV: NodeJS.ProcessEnv = {
  PATH: process.env.PATH ?? "",
  HOME: process.env.HOME ?? "",
  TMPDIR: process.env.TMPDIR ?? tmpdir(),
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  npm_config_offline: "true",
};

export interface Run {
  readonly rc: number;
  readonly out: string;
  readonly err: string;
}

/** The lines of `text` that match `pattern`, counted as grep -c does. */
export const count = (text: string, pattern: RegExp | string): number =>
  text.split("\n").filter((line) => (typeof pattern === "string" ? line.includes(pattern) : pattern.test(line))).length;

export class Repo {
  readonly dir: string;
  readonly bin: string;

  constructor(dir: string) {
    this.dir = dir;
    this.bin = join(dir, "packages", "contracts", "bin", "upgrade-manifest.mjs");
    mkdirSync(dir, { recursive: true });
    this.git("init", "-q", "-b", "main");
    this.git("config", "user.email", "t@example.invalid");
    this.git("config", "user.name", "test");
    mkdirSync(dirname(this.bin), { recursive: true });
    copyFileSync(BIN_SRC, this.bin);
  }

  git(...args: string[]): string {
    return execFileSync("git", args, { cwd: this.dir, env: ENV, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  }

  /** `git checkout -q -B <name> <from>`, forced and cleaned when `clean`. */
  branch(name: string, from: string, clean = false): void {
    if (clean) {
      this.git("checkout", "-q", "-f", "-B", name, from);
      this.git("clean", "-fdq");
    } else this.git("checkout", "-q", "-B", name, from);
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

  edit(file: string, change: (text: string) => string): void {
    this.write(file, change(this.read(file)));
  }

  rm(file: string): void {
    rmSync(this.path(file), { recursive: true, force: true });
  }

  /** `git add -A && git commit -qm <message>`. */
  commit(message: string): void {
    this.git("add", "-A");
    this.git("commit", "-qm", message);
  }

  /** The bin with `args`, from the repository. */
  run(...args: string[]): Run {
    return this.node(this.bin, ...args);
  }

  node(...args: string[]): Run {
    const r = spawnSync(process.execPath, args, { cwd: this.dir, env: ENV, encoding: "utf8" });
    return { rc: r.status ?? 1, out: r.stdout, err: r.stderr };
  }

  /** The JSON manifest at `file`. */
  json<T = Record<string, unknown>>(file: string): T {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  }
}

/** A fresh temporary directory and its removal. */
export const scratch = (prefix: string): { dir: string; done: () => void } => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
};

/**
 * The shared start: a contracts package, a published @x/lib, a template, the
 * change file `first` tagged v7.1.0, then `second` in no tag.
 */
export const releasedRepo = (dir: string): Repo => {
  const repo = new Repo(dir);
  repo.write("packages/contracts/package.json", '{ "name": "@x/contracts", "files": ["bin", "upgrade"], "bin": { "upgrade-manifest": "./bin/upgrade-manifest.mjs" } }\n');
  repo.write("packages/lib/package.json", '{ "name": "@x/lib", "files": ["dist", "fonts"], "exports": { ".": "./dist/index.js" } }\n');
  repo.write("packages/lib/fonts/a.woff2", "font\n");
  repo.write("packages/lib/src/index.ts", "export const a = 1;\n");
  repo.write("templates/land", "echo hi\n");
  repo.write("packages/contracts/upgrade/changes/first.json", '{ "steps": [ { "when": "every app", "do": "first" } ] }\n');
  repo.commit("first");
  repo.git("tag", "v7.1.0");
  repo.write("packages/contracts/upgrade/changes/second.json", '{ "steps": [ { "when": "every app", "do": "second" } ] }\n');
  repo.commit("second");
  return repo;
};
