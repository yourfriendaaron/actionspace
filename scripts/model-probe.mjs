#!/usr/bin/env node
// SECURITY: the agent holds the use of a credential, never its value.
// Policy: WF-25, the model probe tier.
//
//   node scripts/model-probe.mjs [--cap <n>] <test-file>...
//
// Runs model-gated test files against the real model. A probe is a regular,
// non-symlink *.test.ts file directly under `test/live/` that names
// MODEL_API_KEY, the only shape the `test-probe` vitest project runs (its
// include is test/live/*.test.ts); any other file is refused before the key
// is read. `--cap <n>` raises the per-session cap of 5 runs for one
// command; it goes first, so the harness can ask before it runs, and an agent
// passes it only on the director's word.
//
// THE CAP. Each file counts once against a cap kept under the repository's
// common git directory (shared by every worktree), keyed by the session's
// owner process (the nearest ancestor that is neither a shell nor
// `timeout`/`time`) with its start time, so a fresh environment value resets
// nothing: CLAUDE_CODE_SESSION_ID is a label only. A run is counted before it
// starts, so a run that fails still counts.
//
// THE KEY. Read with `sops exec-env` from MODEL_PROBE_KEY_FILE (default
// ~/.config/actionspace/model-api-key.sops.json), held in this process's
// memory, never its environment, a file or an argv, and handed to one child,
// `pnpm exec vitest run --project test-probe --silent=false <files>`, after a `tsc --build`
// that does not get it. Every line of that child's stdout and stderr is
// written with the key replaced by `<redacted>`, because a subprocess can
// print what the agent cannot read.
//
// Exit status: the child's, or 2 for a refusal.

import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

const PROBE_DIR = "test/live";
const KEY_VAR = "MODEL_API_KEY";
const DEFAULT_CAP = 5;
const MIN_KEY_LEN = 8;
const SHELLS = new Set(["sh", "bash", "dash", "ash", "zsh", "ksh", "ksh93", "mksh", "fish"]);

const die = (message) => {
  process.stderr.write(`model-probe: ${message}\n`);
  process.exit(2);
};

const git = (...args) => {
  const run = spawnSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  return run.status === 0 ? run.stdout.trim() : undefined;
};

const root = git("rev-parse", "--show-toplevel");
if (root === undefined) die("not inside a git repository");
const ROOT = realpathSync(root);
const TIER_DIR = existsSync(join(ROOT, PROBE_DIR)) ? realpathSync(join(ROOT, PROBE_DIR)) : "";

const args = process.argv.slice(2);
let cap = DEFAULT_CAP;
if (args[0] === "--cap") {
  const value = args[1];
  if (value === undefined) die("--cap needs a number");
  if (!/^\d+$/.test(value)) die(`--cap must be a positive integer, not '${value}'`);
  cap = Number(value);
  if (cap < 1) die("--cap must be at least 1");
  args.splice(0, 2);
}
if (args.length === 0) die("no test file. Usage: node scripts/model-probe.mjs [--cap <n>] <test-file>...");

// Refuse any file outside the tier, before the key is read.
const files = [];
for (const arg of args) {
  if (arg.startsWith("-")) die(`unknown option '${arg}' (--cap goes first, and only on the director's word)`);
  let stat;
  try {
    stat = lstatSync(arg);
  } catch {
    die(`refusing '${arg}': not a regular file`);
  }
  if (!stat.isFile()) die(`refusing '${arg}': not a regular file`);
  const dir = realpathSync(dirname(arg));
  const name = basename(arg);
  if (TIER_DIR === "" || dir !== TIER_DIR) die(`refusing '${arg}': a model probe is a file directly under ${PROBE_DIR}/ (WF-25)`);
  if (!/\.test\.ts$/.test(name)) die(`refusing '${arg}': a model probe is a *.test.ts file, the only shape the test-probe project runs`);
  if (!readFileSync(join(dir, name), "utf8").includes(KEY_VAR)) die(`refusing '${arg}': not model-gated (it does not name ${KEY_VAR})`);
  files.push(`${PROBE_DIR}/${name}`);
}

// The owner process: the nearest ancestor that is neither a shell nor a wrapper.
const ps = (field, pid) => {
  const run = spawnSync("ps", ["-o", `${field}=`, "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  return run.status === 0 ? run.stdout.trim() : "";
};
const nameOf = (pid) => ps("comm", pid).replace(/^.*\//, "").replace(/^-/, "");
const startedAt = (pid) => {
  if (existsSync("/proc/self/stat")) {
    try {
      const stat = readFileSync(`/proc/${String(pid)}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(") ") + 2).split(" ");
      const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
      return fields.length >= 20 ? `${boot}:${fields[19]}` : "";
    } catch {
      return "";
    }
  }
  return ps("lstart", pid);
};
const ownerOf = () => {
  let pid = process.ppid;
  let outer;
  while (pid > 1) {
    const name = nameOf(pid);
    if (name === "") break;
    if (SHELLS.has(name)) outer = pid;
    else if (name !== "timeout" && name !== "time") return pid;
    pid = Number(ps("ppid", pid));
  }
  return outer ?? process.ppid;
};
const owner = ownerOf();
const ownerStart = startedAt(owner);
if (ownerStart === "") die(`the owner, pid ${String(owner)}, is not a running process: cannot key the run counter`);

const gitDir = git("-C", ROOT, "rev-parse", "--path-format=absolute", "--git-common-dir");
if (gitDir === undefined) die("cannot find the git directory for the run counter");
const counterDir = join(gitDir, "model-probe");
mkdirSync(counterDir, { recursive: true });
const counter = join(counterDir, `owner-${`${String(owner)}-${ownerStart}`.replace(/[^A-Za-z0-9_-]/g, "")}`);
const session = (process.env.CLAUDE_CODE_SESSION_ID ?? "").replace(/\n/g, " ").trim();
const label = `${session ? `session ${session}, ` : ""}${nameOf(owner)} pid ${String(owner)}`;

// The counter's read-check-write holds an exclusive lock file.
const lock = `${counter}.lock`;
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
let held = false;
for (let tries = 0; !held; tries += 1) {
  try {
    closeSync(openSync(lock, "wx"));
    held = true;
  } catch {
    if (tries >= 50) die(`cannot take the counter lock at ${lock}: another probe holds it; remove it if no probe is running`);
    sleep(100);
  }
}
const release = () => {
  if (held) rmSync(lock, { force: true });
  held = false;
};
process.on("exit", release);
const refuse = (message) => {
  release();
  die(message);
};

const usedText = existsSync(counter) ? readFileSync(counter, "utf8").trim() : "0";
if (!/^\d+$/.test(usedText)) refuse(`the run counter ${counter} is corrupt; refusing`);
const used = Number(usedText);
const want = used + files.length;
if (want > cap) refuse(`run cap reached: ${String(used)} of ${String(cap)} probe runs used by ${label}, ${String(files.length)} more asked. Raising it is the director's call (--cap <n>; WF-25).`);

// The key, for the one child. Fail closed: no key, nothing runs.
const keyFile = process.env.MODEL_PROBE_KEY_FILE || join(homedir(), ".config/actionspace/model-api-key.sops.json");
const read = spawnSync("sops", ["exec-env", keyFile, `printf "%s\\n" "$${KEY_VAR}"`], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
if (read.status !== 0 || typeof read.stdout !== "string") refuse("could not read the key (sops exec-env failed)");
const key = read.stdout.replace(/\r?\n$/, "").replace(/\r$/, "");
if (/[\r\n]/.test(key)) refuse("the key read spans more than one line; refusing to redact only part of it");
if (key.length < MIN_KEY_LEN) refuse("the key read is empty or too short to redact; refusing");

writeFileSync(counter, `${String(want)}\n`);
process.stderr.write(`model-probe: run ${String(used + 1)}-${String(want)} of ${String(cap)} (${label})\n`);
release();

const build = spawnSync("pnpm", ["exec", "tsc", "--build"], { cwd: ROOT, stdio: ["ignore", "inherit", "inherit"] });
if (build.status !== 0) process.exit(build.status ?? 1);

/** Writes the stream line by line with every occurrence of the key replaced. */
const redact = (from, to) =>
  new Promise((resolve) => {
    let pending = "";
    from.setEncoding("utf8");
    from.on("data", (chunk) => {
      pending += chunk;
      const end = pending.lastIndexOf("\n");
      if (end < 0) return;
      to.write(pending.slice(0, end + 1).split(key).join("<redacted>"));
      pending = pending.slice(end + 1);
    });
    from.on("end", () => {
      if (pending !== "") to.write(pending.split(key).join("<redacted>"));
      resolve();
    });
  });

// `--silent=false`: a probe's console lines are its run record, and vitest's
// agent and CI reporter drops a passing test's console unless told not to.
const child = spawn("pnpm", ["exec", "vitest", "run", "--project", "test-probe", "--silent=false", ...files], {
  cwd: ROOT,
  env: { ...process.env, [KEY_VAR]: key },
  stdio: ["ignore", "pipe", "pipe"],
});
const streams = Promise.all([redact(child.stdout, process.stdout), redact(child.stderr, process.stderr)]);
child.on("close", async (code, signal) => {
  await streams;
  process.exitCode = code ?? (signal ? 1 : 0);
});
