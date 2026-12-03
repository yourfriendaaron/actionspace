#!/usr/bin/env node
// node scripts/canary.mjs [--no-build] [--keep]: the release, packed as
// publish.yml packs it, installed in a reference adopter, so a release that
// refuses what it directs adopters to write goes red before it merges (every
// merge to main publishes). The adopter is test/canary/: desk, an app with
// the change read, learning writes, an erasure path, a display and a Carbon UI
// with a settings page loaded with import(); assist, an app that runs an
// agent; and kernel.
//
// In order, each a tier named on failure:
//   build        `pnpm run -s build` here (skipped by --no-build)
//   pack         `pnpm pack` of every package without "private": true; the
//                contracts package from a copy with the doctrine staged into
//                it, as publish.yml stages it
//   install      test/canary/ copied to a temporary directory, every pack and
//                the adopter's third-party dependencies at the versions this
//                repository's install holds, under this repository's install
//                controls with each pack as the override of its name
//   regen        the apps built, the conformance and capability-snapshot
//                templates copied in from the contracts pack, each app's
//                snapshot written by the pack's registry-snapshot.mjs, and the
//                ui-bundle template filled in as desk's
//   lint         the adopter's `pnpm run lint`
//   conformance  test/conformance.test.ts: checkRepository over every app
//   snapshot     each app's capability-snapshot.test.ts
//   unit         the apps' own tests
//   bundle       desk's ui-bundle.test.ts (DSN-28)
//
// The temporary directory is under CANARY_TMPDIR, else RUNNER_TEMP, else
// ~/.cache/actionspace-canary; a node_modules above it is refused, since Node
// would resolve a dependency a pack forgot to declare from there. --keep
// leaves it and prints it: after a passing run with its packs/ directory, one
// .tgz per package, the candidate packs an adopter's ask is tried on
// (WF-29b), each stamped and named 0.0.0-g<short commit>, beside their
// SHA256SUMS, the folder that goes to the asker as is; after a failed or
// stopped run with the failed tier or the signal, and no packs line.
//
// Exit 0: every tier passed. 1: a tier failed, `canary: <tier> failed:
// <cause>`. 2: a usage or setup error.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const USAGE = "usage: node scripts/canary.mjs [--no-build] [--keep]";
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SCOPE = "@yourfriendaaron/";
/** The adopter's direct third-party dependencies, at the versions this repository's install holds. */
const THIRD_PARTY = [
  "typescript",
  "@typescript/native",
  "eslint",
  "@typescript-eslint/parser",
  // conformance's own dependencies, which move with the parser above: unpinned, they resolve past it.
  "@typescript-eslint/eslint-plugin",
  "@typescript-eslint/utils",
  "vitest",
  "@types/node",
  "dependency-cruiser",
  "zod",
  "hono",
  "jose",
  "@modelcontextprotocol/sdk",
  // desk's UI: the design system's peers and the bundler the ui-bundle template drives.
  "react",
  "react-dom",
  "@types/react",
  "@types/react-dom",
  "@carbon/react",
  "@carbon/styles",
  "@tanstack/react-query",
  "sass",
  "vite",
  "@vitejs/plugin-react",
  // The kernel app's migrate connects one session itself.
  "pg",
  "@types/pg",
];
/** The ui-bundle template's fill-ins for desk's UI, each line found by its literal start, as an adopter fills them in. */
const UI_BUNDLE_FILL = [
  [
    "const LAZY_PAGES: readonly string[] = ",
    `const LAZY_PAGES: readonly string[] = [fileURLToPath(new URL("../ui/src/pages/settings.tsx", import.meta.url))];`,
  ],
  // desk's UI measured 108142 bytes built for production and 263855 built for development: the ceiling sits
  // between them, so a template that ships development code fails the bundle tier.
  ["const EAGER_JS_GZIP_BYTES = ", "const EAGER_JS_GZIP_BYTES = 130_000;"],
];
/**
 * The conformance template's fill-ins once apps/kernel exists, each inserted after the line with its literal
 * start: the kernel's audit validator (AUD-09), its automatic grants, none (AUTHZ-14), and its committed
 * environment manifests (WF-21b).
 */
const CONFORMANCE_FILL = [
  [
    'import type { RepositoryAppOptions, RepositoryOptions } from "@yourfriendaaron/conformance";',
    'import { auditIngestRequestSchema, environmentManifestHostnames, validateEnvironmentManifest } from "@yourfriendaaron/capability";',
    'import { ENVIRONMENT_MANIFESTS } from "../apps/kernel/src/config/environments.js";',
  ],
  [
    "  const options: RepositoryOptions = {",
    "    auditValidator: (envelope) => auditIngestRequestSchema.safeParse(envelope).success,",
    // The canary's kernel declares no automatic grant (AUTHZ-14), so every app is grant-only.
    "    automaticGrants: [],",
    "    environment: { manifests: ENVIRONMENT_MANIFESTS, validate: validateEnvironmentManifest, hostnames: environmentManifestHostnames },",
  ],
];

let build = true;
let keep = false;
for (const arg of process.argv.slice(2)) {
  if (arg === "--no-build") build = false;
  else if (arg === "--keep") keep = true;
  else {
    console.error(USAGE);
    process.exit(arg === "-h" || arg === "--help" ? 0 : 2);
  }
}

const started = Date.now();
const base = process.env["CANARY_TMPDIR"] ?? process.env["RUNNER_TEMP"] ?? join(homedir(), ".cache", "actionspace-canary");
mkdirSync(base, { recursive: true });
for (let dir = resolve(base); dir !== dirname(dir); dir = dirname(dir)) {
  if (existsSync(join(dir, "node_modules"))) {
    console.error(`canary: ${join(dir, "node_modules")} is above ${base} and would hide a dependency a pack does not declare; set CANARY_TMPDIR`);
    process.exit(2);
  }
}
const work = mkdtempSync(join(base, "canary-"));
const adopter = join(work, "adopter");
const packs = join(work, "packs");
const passed = [];

/** The packs line only after every tier passed, so packs from a failed or stopped run are never handed on as a candidate. */
function finish(code, why = "") {
  if (keep && code === 0) writeSums();
  if (keep) console.log(code === 0 ? `canary: kept ${work}, packs in ${packs}` : `canary: kept ${work} (${why})`);
  else rmSync(work, { recursive: true, force: true });
  process.exit(code);
}
/** The packs' SHA256SUMS, which the asker checks after the folder arrives. */
function writeSums() {
  const sums = readdirSync(packs)
    .filter((f) => f.endsWith(".tgz"))
    .sort()
    .map((file) => `${createHash("sha256").update(readFileSync(join(packs, file))).digest("hex")}  ${file}`);
  writeFileSync(join(packs, "SHA256SUMS"), `${sums.join("\n")}\n`);
}
process.on("SIGINT", () => finish(130, "interrupted"));
process.on("SIGTERM", () => finish(143, "terminated"));

/** Runs one tier; a throw or a non-zero command ends the run, naming the tier. */
function tier(name, body) {
  console.log(`canary: ${name}`);
  try {
    body();
  } catch (error) {
    console.error(`canary: ${name} failed: ${error instanceof Error ? error.message : String(error)}`);
    finish(1, `${name} failed`);
  }
  passed.push(name);
}

function run(cwd, command, ...argv) {
  const result = spawnSync(command, argv, { cwd, stdio: "inherit", env: { ...process.env, IBM_TELEMETRY_DISABLED: "true" } });
  if (result.error !== undefined) throw result.error;
  if (result.status !== 0) throw new Error(`${command} ${argv.join(" ")} exited ${String(result.status ?? result.signal)}`);
}

/** `run`, its output printed only when it fails: `pnpm pack` lists every file it packs. */
function quiet(cwd, command, ...argv) {
  const result = spawnSync(command, argv, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if (result.error !== undefined) throw result.error;
  if (result.status !== 0) {
    process.stderr.write(`${result.stdout}${result.stderr}`);
    throw new Error(`${command} ${argv.join(" ")} exited ${String(result.status ?? result.signal)}`);
  }
}

const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
/** One file of a pack, read without unpacking it. */
const fromPack = (tarball, path) => execFileSync("tar", ["-xzOf", tarball, `package/${path}`], { encoding: "utf8" });

/** The version this repository's install resolved `name` to, as a pnpm specifier. */
function installed(name) {
  const homes = [ROOT, ...readdirSync(join(ROOT, "packages")).map((dir) => join(ROOT, "packages", dir))];
  for (const home of homes) {
    const manifest = join(home, "node_modules", name, "package.json");
    if (!existsSync(manifest)) continue;
    const { name: real, version } = readJson(manifest);
    return real === name ? version : `npm:${real}@${version}`;
  }
  throw new Error(`${name} is not installed in this repository; run the frozen install first`);
}

if (build) tier("build", () => run(ROOT, "pnpm", "run", "-s", "build"));

tier("pack", () => {
  mkdirSync(packs, { recursive: true });
  for (const dir of readdirSync(join(ROOT, "packages")).sort()) {
    const home = join(ROOT, "packages", dir);
    if (!existsSync(join(home, "package.json")) || readJson(join(home, "package.json")).private === true) continue;
    if (readJson(join(home, "package.json")).name !== `${SCOPE}contracts`) {
      quiet(home, "pnpm", "pack", "--pack-destination", packs);
      continue;
    }
    // publish.yml: the contracts package ships the root doctrine, staged into a copy so this tree is not written.
    const stage = join(work, "contracts");
    const skipped = new Set(["node_modules", "contracts", "templates"].map((name) => join(home, name)));
    cpSync(home, stage, { recursive: true, filter: (src) => !skipped.has(src) });
    for (const doctrine of ["contracts", "templates"]) cpSync(join(ROOT, doctrine), join(stage, doctrine), { recursive: true });
    // pnpm publish packs the workspace root's LICENSE into a package that has none; the copy is outside the workspace.
    if (!readdirSync(stage).some((name) => /^LICEN[CS]E(?:\..+)?$/i.test(name))) {
      for (const name of readdirSync(ROOT).filter((n) => /^LICEN[CS]E(?:\..+)?$/.test(n))) cpSync(join(ROOT, name), join(stage, name));
    }
    quiet(stage, "pnpm", "pack", "--pack-destination", packs);
  }
  // Kept packs are a candidate (WF-29b): stamped 0.0.0-g<short commit> so an installed tree tells candidates
  // apart, and named for it, so two candidates never share a file name beside the asker's terminal.
  if (!keep) return;
  // The stamp names HEAD, so a tree with uncommitted changes would label its packs with a commit they are not.
  if (execFileSync("git", ["status", "--porcelain"], { cwd: ROOT, encoding: "utf8" }).trim() !== "") {
    throw new Error("canary --keep stamps packs with HEAD's commit: commit or drop the uncommitted changes first");
  }
  const version = `0.0.0-g${execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: ROOT, encoding: "utf8" }).trim()}`;
  const unpacked = join(work, "stamp");
  for (const file of readdirSync(packs).filter((f) => f.endsWith(".tgz"))) {
    rmSync(unpacked, { recursive: true, force: true });
    mkdirSync(unpacked);
    execFileSync("tar", ["-xzf", join(packs, file), "-C", unpacked]);
    const manifest = join(unpacked, "package", "package.json");
    // A release's ranges on its sibling packages name its own version; so do a candidate's, or its peer check warns.
    const stamped = { ...readJson(manifest), version };
    for (const field of ["dependencies", "peerDependencies", "optionalDependencies"]) {
      for (const name of Object.keys(stamped[field] ?? {}).filter((n) => n.startsWith(SCOPE))) stamped[field][name] = version;
    }
    writeFileSync(manifest, `${JSON.stringify(stamped, null, 2)}\n`);
    rmSync(join(packs, file));
    execFileSync("tar", ["-czf", join(packs, file.replace(/-0\.0\.0\.tgz$/, `-${version}.tgz`)), "-C", unpacked, "package"]);
  }
  rmSync(unpacked, { recursive: true, force: true });
});

tier("install", () => {
  const tarballs = new Map();
  for (const file of readdirSync(packs).filter((f) => f.endsWith(".tgz")).sort()) {
    const tarball = join(packs, file);
    tarballs.set(JSON.parse(fromPack(tarball, "package.json")).name, tarball);
  }
  if (!tarballs.has(`${SCOPE}contracts`)) throw new Error(`no ${SCOPE}contracts pack in ${packs}`);
  cpSync(join(ROOT, "test", "canary"), adopter, { recursive: true, filter: (src) => !/[/\\](?:node_modules|dist|dist-ui)$/.test(src) });

  const manifest = readJson(join(adopter, "package.json"));
  manifest.packageManager = readJson(join(ROOT, "package.json")).packageManager;
  manifest.devDependencies = {};
  for (const [name, tarball] of tarballs) manifest.devDependencies[name] = `file:${tarball}`;
  for (const name of THIRD_PARTY) manifest.devDependencies[name] = installed(name);
  writeFileSync(join(adopter, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);

  // This repository's install controls over the adopter's apps, with each pack as the override of its name, so
  // a pack's dependency on another resolves to that pack and never to the registry.
  const lines = readFileSync(join(ROOT, "pnpm-workspace.yaml"), "utf8").replace(/^packages:\n(?: {2}- .*\n)+/m, 'packages:\n  - "apps/*"\n').split("\n");
  const pins = [...tarballs].map(([name, tarball]) => `  "${name}": "file:${tarball}"`);
  const at = lines.findIndex((line) => line === "overrides:");
  if (at === -1) lines.push("overrides:", ...pins);
  else lines.splice(at + 1, 0, ...pins);
  writeFileSync(join(adopter, "pnpm-workspace.yaml"), lines.join("\n"));

  run(adopter, "pnpm", "install", "--lockfile-only");
  run(adopter, "pnpm", "install", "--frozen-lockfile");
});

tier("regen", () => {
  run(adopter, "pnpm", "run", "-s", "build");
  const templates = join(adopter, "node_modules", "@yourfriendaaron", "contracts", "templates");
  mkdirSync(join(adopter, "test"), { recursive: true });
  const conformance = readFileSync(join(templates, "conformance.test.ts"), "utf8").split("\n");
  for (const [start, ...added] of CONFORMANCE_FILL) {
    const at = conformance.findIndex((text) => text.startsWith(start));
    if (at === -1) throw new Error(`templates/conformance.test.ts has no line starting "${start}" to fill in after`);
    conformance.splice(at + 1, 0, ...added);
  }
  writeFileSync(join(adopter, "test", "conformance.test.ts"), conformance.join("\n"));
  for (const app of readdirSync(join(adopter, "apps")).sort()) {
    const dir = join("apps", app);
    run(adopter, "node", join(templates, "registry-snapshot.mjs"), join(dir, "dist", "capabilities", "index.js"), "registry", join(dir, "capability-snapshot.json"), join(dir, "surface-matrix.json"));
    // The template's first case refuses an empty registry, and the kernel app registers none of its own.
    if (readJson(join(adopter, dir, "capability-snapshot.json")).length === 0) continue;
    cpSync(join(templates, "capability-snapshot.test.ts"), join(adopter, dir, "test", "capability-snapshot.test.ts"));
  }
  // desk's UI, built as the kernel serves it: the sign-in journey and the bundle tier read dist-ui.
  run(adopter, "pnpm", "exec", "vite", "build", "--config", join("apps", "desk", "vite.config.ts"), "--logLevel", "warn");
  const lines = readFileSync(join(templates, "ui-bundle.test.ts"), "utf8").split("\n");
  for (const [start, line] of UI_BUNDLE_FILL) {
    const at = lines.findIndex((text) => text.startsWith(start));
    if (at === -1) throw new Error(`templates/ui-bundle.test.ts has no line starting "${start}" to fill in`);
    lines[at] = line;
  }
  writeFileSync(join(adopter, "apps", "desk", "test", "ui-bundle.test.ts"), lines.join("\n"));
  const git = (...argv) => run(adopter, "git", ...argv);
  git("init", "-q", "-b", "main");
  git("config", "user.email", "canary@example.invalid");
  git("config", "user.name", "canary");
  git("config", "commit.gpgsign", "false");
  git("add", "-A");
  git("commit", "-q", "--no-verify", "-m", "the reference adopter on the packed release");
});

tier("lint", () => run(adopter, "pnpm", "run", "-s", "lint"));
tier("conformance", () => run(adopter, "pnpm", "exec", "vitest", "run", "test/conformance.test.ts"));
tier("snapshot", () => run(adopter, "pnpm", "exec", "vitest", "run", "capability-snapshot.test.ts"));
tier("unit", () => run(adopter, "pnpm", "exec", "vitest", "run", "apps/", "--exclude", "**/capability-snapshot.test.ts", "--exclude", "**/ui-bundle.test.ts"));
tier("bundle", () => run(adopter, "pnpm", "exec", "vitest", "run", "apps/desk/test/ui-bundle.test.ts"));

console.log(`canary: passed: ${passed.join(" ")} (${String(Math.round((Date.now() - started) / 1000))}s)`);
finish(0);
