/**
 * `upgrade-manifest` build, show, apply and delta over a throwaway repository:
 * the release a change file ships in comes from the oldest tag holding it,
 * build writes the version it publishes and copies the older manifests from
 * the published pack, a raised peer floor and changed shipped Sass derive
 * their steps (each only in releases published once its kind existed), show
 * reads the shipped manifests (an rc's open minor only with --pre), apply runs
 * each step's apply script from the adopter's root, and delta refuses a
 * route, capability or namespaced list entry no change file names. WF-29,
 * WF-29a, WF-19a.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ENV, Repo, count, releasedRepo, scratch } from "./fixture-repo.js";

const tmp = scratch("upgrade-manifest-build-");
afterAll(tmp.done);
const t = (name: string): string => join(tmp.dir, name);
const repo = releasedRepo(t("repo"));
const UPGRADE = "packages/contracts/upgrade";
const CHANGES = `${UPGRADE}/changes`;
const LIB = "packages/lib/package.json";
const changesOf = (file: string): unknown => repo.json<{ changes: unknown }>(file).changes;
const steps = (release: string): string[] =>
  repo.json<{ steps: { when: string; do: string }[] }>(repo.path(`${UPGRADE}/${release}.json`)).steps.map((s) => `${s.when}: ${s.do}`);
const releases = (out: string): string => JSON.parse(out).manifests.map((m: { release: string }) => m.release).join(" ");
const clearManifests = (): void => {
  for (const file of readdirSync(repo.path(UPGRADE))) if (file.endsWith(".json")) repo.rm(`${UPGRADE}/${file}`);
};

describe("build and show", () => {
  it("assigns each change file to the oldest tag that holds it", () => {
    const r = repo.run("build", "--version", "7.2.0", "--notes", t("notes.md"));
    expect(r.rc, "build exits 0").toBe(0);
    expect(changesOf(repo.path(`${UPGRADE}/7.1.0.json`)), "7.1.0 holds the tagged change").toEqual(["first"]);
    expect(changesOf(repo.path(`${UPGRADE}/7.2.0.json`)), "7.2.0 holds the untagged change").toEqual(["second"]);
    expect(count(readFileSync(t("notes.md"), "utf8"), /^- \*\*every app:\*\* second$/), "the notes render the step").toBe(1);
    expect(repo.run("build", "--version", "7.2.0", "--dir", t("elsewhere")).rc, "build --dir exits 0").toBe(0);
    expect(readdirSync(t("elsewhere")).sort(), "build --dir writes every manifest there").toEqual(["7.1.0.json", "7.2.0.json"]);
    expect(readFileSync(t("elsewhere/7.2.0.json"), "utf8"), "build --dir writes the same 7.2.0").toBe(repo.read(`${UPGRADE}/7.2.0.json`));
  });

  it("show lists everything above --from, oldest first", () => {
    expect(releases(repo.run("show", "--from", "7.0.0").out), "show from 7.0.0 lists both").toBe("7.1.0 7.2.0");
    expect(count(repo.run("show", "--from", "6.0.0").out, '"uncovered"'), "show below the gated release names what is uncovered").toBe(1);
    expect(count(repo.run("show", "--from", "7.1.0").out, '"uncovered"'), "show from a gated release has no uncovered note").toBe(0);
    expect(releases(repo.run("show", "--from", "7.1.0").out), "show from 7.1.0 lists the newer").toBe("7.2.0");
    let r = repo.run("show", "--from", "7.0.0", "--to", "8.0.0");
    expect(r.rc, "show refuses a --to with no manifest").toBe(1);
    expect(count(r.err, "shipped: 7.1.0, 7.2.0"), "and names what is shipped").toBe(1);
    expect(repo.run("show", "--from", "7.2.0", "--to", "7.1.0").rc, "show refuses a --to below --from").toBe(1);
    clearManifests();
    r = repo.run("show", "--from", "7.0.0");
    expect(r.rc, "show with no manifest exits 1").toBe(1);
    expect(count(r.err, "predates the manifest"), "show with no manifest names the fallback").toBe(1);
  });

  it.each([
    ["show", ["--from", "7.0.0", "--too", "7.1.0"], "--too", "--from, --to, --pre, --dir"],
    ["apply", ["--from", "7.0.0", "--root", ".", "--dryrun", "x"], "--dryrun", "--from, --to, --pre, --dry-run, --root, --dir"],
    ["build", ["--version", "7.2.0", "--note", "x"], "--note", "--version, --notes, --dir, --published"],
    ["check", ["--bases", "main"], "--bases", "--base, --head, --exempt"],
    ["delta", ["--version", "7.2.0", "--base", "main"], "--base", "--version"],
  ])("%s refuses a flag it does not take and names the ones it does", (command, given, unknown, accepted) => {
    const r = repo.run(command, ...given);
    expect(r.rc).toBe(1);
    expect(r.err).toContain(`${command} takes no ${unknown}; it takes ${accepted}`);
  });

  it("lists a renamed released change file in no later manifest", () => {
    repo.branch("renamed", "main");
    repo.write(`${CHANGES}/check-land-speed.json`, '{ "none": "renamed" }\n');
    repo.commit("renamed");
    const r = repo.run("build", "--version", "12.0.0", "--published", "none", "--dir", t("renamed"));
    expect(r.rc, r.err).toBe(0);
    expect(changesOf(t("renamed/12.0.0.json")), "the version being built leaves it out").toEqual(["second"]);
    repo.branch("main-again", "main", true);
  });

  it("build refuses a pin outside the backfill, and a shallow clone", () => {
    repo.write(`${CHANGES}/future.json`, '{ "release": "9.0.0", "none": "x" }\n');
    const r = repo.run("build", "--version", "7.2.0");
    expect(r.rc, "build refuses a pin outside the backfill").toBe(1);
    expect(count(r.err, 'future: release "9.0.0" is not a backfilled release'), "and names it").toBe(1);
    repo.rm(`${CHANGES}/future.json`);
    execFileSync("git", ["clone", "-q", "--depth", "1", `file://${repo.dir}`, t("shallow")], { env: ENV });
    const shallow = repo.node(join(t("shallow"), "packages/contracts/bin/upgrade-manifest.mjs"), "build", "--version", "7.2.0");
    expect(shallow.rc, "build refuses a shallow clone").toBe(1);
  });
});

describe("derived steps", () => {
  it("a raised peer floor derives a step per floor", () => {
    repo.branch("peers", "main");
    const lib = (peers: string): void =>
      repo.write(LIB, `{ "name": "@x/lib", "files": ["dist", "fonts"], "exports": { ".": "./dist/index.js" }, "peerDependencies": ${peers}, "peerDependenciesMeta": { "y": { "optional": true } } }\n`);
    lib('{ "z": "^1.0.0", "y": "^2.0.0" }');
    repo.commit("peers-base");
    repo.git("tag", "v8.0.0");
    lib('{ "z": "^1.2.0", "y": "^2.1.0" }');
    repo.commit("peers-raised");
    expect(repo.run("build", "--version", "8.1.0", "--notes", t("notes.md")).rc, "build with a raised peer floor exits 0").toBe(0);
    expect(steps("8.1.0"), "the built manifest carries a step per raised floor").toEqual([
      "an adopter that installs @x/lib: Move z to >= 1.2.0: @x/lib's peer range for it is now ^1.2.0, the z actionspace tests on.",
      "an adopter that installs @x/lib: If it installs y, move it to >= 2.1.0: @x/lib's peer range for it is now ^2.1.0, the y actionspace tests on.",
    ]);
    expect(steps("8.0.0"), "a release that only added peers derives no step").toEqual(["every app: second"]);
    expect(count(readFileSync(t("notes.md"), "utf8"), /^- \*\*an adopter that installs @x\/lib:\*\* Move z to >= 1\.2\.0/), "the notes render the derived step").toBe(1);
    clearManifests();
    repo.git("tag", "-d", "v8.0.0");
    repo.branch("main-again", "main", true);
  });

  it("changed shipped Sass derives a step to compile a committed stylesheet again", () => {
    repo.branch("sass", "main");
    repo.write(LIB, '{ "name": "@x/lib", "files": ["dist", "fonts", "styles.scss", "_part.scss"], "exports": { ".": "./dist/index.js" } }\n');
    repo.write("packages/lib/styles.scss", "a { color: red; }\n");
    repo.write("packages/lib/_part.scss", "b { color: red; }\n");
    repo.write("packages/lib/.storybook/preview.scss", "c { color: red; }\n");
    repo.commit("sass-base");
    repo.git("tag", "v8.15.0");
    repo.write("packages/lib/_part.scss", "b { color: blue; }\n");
    repo.write("packages/lib/.storybook/preview.scss", "c { color: blue; }\n");
    repo.commit("sass-changed");
    expect(repo.run("build", "--version", "8.16.0").rc, "build with changed Sass exits 0").toBe(0);
    const compile = (files: string): string =>
      `an adopter that commits a stylesheet compiled from @x/lib's Sass: Compile it again from this release and commit the result: ${files} changed, so a stylesheet built from the release before no longer matches what the package's styles produce.`;
    expect(steps("8.16.0"), "the built manifest carries a step to compile the stylesheet again").toEqual([compile("_part.scss")]);
    expect(steps("8.15.0"), "a release that added shipped Sass derives the step too").toEqual(["every app: second", compile("_part.scss, styles.scss")]);
    repo.write("packages/lib/src/index.ts", "export const a = 2;\n");
    repo.commit("no-sass");
    repo.git("tag", "v8.16.0");
    repo.run("build", "--version", "8.17.0");
    expect(steps("8.17.0"), "a release that changed no shipped Sass derives none").toEqual([]);
    clearManifests();
    repo.git("tag", "-d", "v8.16.0", "v8.15.0");
    repo.branch("main-again", "main", true);
  });

  it("a derived kind reaches only releases published once it existed", () => {
    repo.branch("sass-floor", "main");
    repo.write(LIB, '{ "name": "@x/lib", "files": ["dist", "fonts", "styles.scss"], "exports": { ".": "./dist/index.js" } }\n');
    repo.write("packages/lib/styles.scss", "a { color: red; }\n");
    repo.commit("sass-old");
    repo.git("tag", "v8.14.0");
    repo.write("packages/lib/src/index.ts", "export const a = 2;\n");
    repo.commit("no-sass");
    expect(repo.run("build", "--version", "8.15.0").rc, "build across the stylesheet kind's floor exits 0").toBe(0);
    expect(steps("8.14.0"), "a release below the stylesheet kind's floor gains no derived step").toEqual(["every app: second"]);
    expect(steps("8.15.0"), "and the release built derives none for Sass it did not change").toEqual([]);
    clearManifests();
    repo.git("tag", "-d", "v8.14.0");
    repo.branch("main-again", "main", true);
  });
});

describe("release channel", () => {
  it("orders versions: an rc of X.Y.Z before it, build metadata ignored", async () => {
    const { compareVersions } = (await import(new URL(`file://${repo.bin}`).href)) as { compareVersions: (a: string, b: string) => number };
    expect(["7.2.0", "7.2.0-rc.10", "7.2.0-rc.2", "7.1.0", "7.2.0-rc.1"].sort(compareVersions)).toEqual(["7.1.0", "7.2.0-rc.1", "7.2.0-rc.2", "7.2.0-rc.10", "7.2.0"]);
    expect(compareVersions("7.2.0+build.abc", "7.2.0")).toBe(0);
  });

  it("show lists an rc pack's open minor only with --pre", () => {
    const rcpack = t("rcpack");
    mkdirSync(rcpack);
    writeFileSync(join(rcpack, "package.json"), '{ "name": "@x/contracts", "version": "7.2.0-rc.2" }\n');
    repo.run("build", "--version", "7.2.0", "--published", "none", "--dir", join(rcpack, "upgrade"));
    const show = (...args: string[]) => repo.run("show", ...args, "--dir", join(rcpack, "upgrade"));
    expect(releases(show("--from", "7.0.0").out), "show on an rc's pack skips its open minor").toBe("7.1.0");
    expect(releases(show("--from", "7.0.0", "--pre").out), "show --pre lists it").toBe("7.1.0 7.2.0");
    expect(releases(show("--from", "7.2.0-rc.1", "--pre").out), "show --from an rc lists the stable it precedes").toBe("7.2.0");
    const r = show("--from", "7.0.0", "--to", "7.2.0");
    expect(r.rc, "show --to the open minor without --pre is refused").toBe(1);
    expect(count(r.err, "pass --pre"), "and says to pass --pre").toBe(1);
    expect(releases(show("--from", "0.0.0+build.abc1234", "--pre").out), "show --from a version with build metadata parses").toBe("7.1.0 7.2.0");
    writeFileSync(join(rcpack, "package.json"), '{ "name": "@x/contracts", "version": "7.2.0" }\n');
    expect(releases(show("--from", "7.0.0").out), "once stable, show lists it with no --pre").toBe("7.1.0 7.2.0");
    expect(show("--from", "7.x").rc, "show refuses a --from that is no version").toBe(1);
  });

  it("build copies the older manifests from the published pack and writes only the open minor's", () => {
    const pub = t("published/package/upgrade");
    mkdirSync(pub, { recursive: true });
    writeFileSync(join(pub, "7.1.0.json"), '{ "release": "7.1.0", "changes": ["as-published"] }\n');
    writeFileSync(join(pub, "7.2.0.json"), '{ "release": "7.2.0", "changes": ["stale"] }\n');
    execFileSync("tar", ["-czf", t("published.tgz"), "-C", t("published"), "package"], { env: ENV });
    const r = repo.run("build", "--version", "7.2.0", "--published", t("published.tgz"), "--dir", t("frompack"));
    expect(r.rc, "build from a published pack exits 0").toBe(0);
    expect(readFileSync(t("frompack/7.1.0.json"), "utf8"), "the older manifest is the published one, byte for byte").toBe(readFileSync(join(pub, "7.1.0.json"), "utf8"));
    expect(changesOf(t("frompack/7.2.0.json")), "the open minor's is built from the change files").toEqual(["second"]);
    expect(count(r.out + r.err, "copied 7.1.0 from the published pack"), "and build says what it copied").toBe(1);
    repo.run("build", "--version", "7.2.0", "--published", t("published/package"), "--dir", t("fromdir"));
    expect(readFileSync(t("fromdir/7.1.0.json"), "utf8"), "an unpacked published pack serves the same").toBe(readFileSync(join(pub, "7.1.0.json"), "utf8"));
    repo.run("build", "--version", "7.2.0", "--published", "none", "--dir", t("rebuilt"));
    expect(changesOf(t("rebuilt/7.1.0.json")), "--published none rebuilds the older manifests").toEqual(["first"]);
    const offline = repo.run("build", "--version", "7.2.0", "--dir", t("offline"));
    expect(changesOf(t("offline/7.1.0.json")), "with nothing fetched, build rebuilds them").toEqual(["first"]);
    expect(count(offline.err, "fetched nothing"), "and says so").toBe(1);
    expect(repo.run("build", "--version", "7.2.0", "--published", t("no-such.tgz"), "--dir", t("missing")).rc, "a --published that does not exist is refused").toBe(1);
  });

  it("goes_red errors at the next major for lint rules and conformance, the next minor otherwise", () => {
    repo.write(
      `${CHANGES}/reds.json`,
      '{ "goes_red": [ { "id": "r1", "kind": "lint-rule", "what": "a", "silencer": "b" }, { "id": "c1", "kind": "conformance", "what": "a", "silencer": "b" }, { "id": "s1", "kind": "script", "what": "a", "silencer": "b" }, { "id": "r2", "kind": "lint-rule", "what": "a", "silencer": "b", "error": "7.4.0" } ] }\n',
    );
    repo.run("build", "--version", "7.2.0", "--published", "none", "--dir", t("reds"));
    const reds = repo.json<{ goes_red: { id: string; warn: string; error: string }[] }>(t("reds/7.2.0.json")).goes_red;
    expect(reds.map((g) => [g.id, g.warn, g.error].join(" "))).toEqual(["r1 7.2.0 8.0.0", "c1 7.2.0 8.0.0", "s1 7.2.0 7.3.0", "r2 7.2.0 7.4.0"]);
    repo.rm(`${CHANGES}/reds.json`);
  });

  it("apply runs each step's script, in version order, from the adopter's root", () => {
    const adopter = t("adopter");
    mkdirSync(adopter);
    repo.write(
      `${UPGRADE}/apply/mark.mjs`,
      'import { appendFileSync, realpathSync } from "node:fs";\nimport { join } from "node:path";\nconst root = process.argv[process.argv.indexOf("--root") + 1];\nappendFileSync(join(root, "applied.txt"), `mark ${realpathSync(process.cwd()) === realpathSync(root) ? "in-root" : "elsewhere"}\\n`);\n',
    );
    repo.write(`${UPGRADE}/apply/broken.mjs`, "process.exit(3);\n");
    repo.write(`${CHANGES}/marked.json`, '{ "steps": [ { "when": "every app", "do": "Mark it.", "apply": "upgrade/apply/mark.mjs" }, { "when": "every app", "do": "Judge it." } ] }\n');
    repo.run("build", "--version", "7.2.0", "--published", "none");
    let r = repo.run("apply", "--from", "7.1.0", "--root", adopter, "--dry-run");
    expect(r.rc, "apply --dry-run exits 0").toBe(0);
    expect(count(r.out, "would run 7.2.0 upgrade/apply/mark.mjs"), "apply --dry-run names the script").toBe(1);
    expect(existsSync(join(adopter, "applied.txt")), "and runs nothing").toBe(false);
    r = repo.run("apply", "--from", "7.1.0", "--root", adopter);
    expect(r.rc, "apply runs a step's apply script").toBe(0);
    expect(readFileSync(join(adopter, "applied.txt"), "utf8"), "from the adopter's root").toBe("mark in-root\n");
    r = repo.run("apply", "--from", "7.2.0", "--root", adopter);
    expect(count(r.out, "no step in the range carries an apply script"), "apply with no script in the range says so").toBe(1);
    repo.write(`${CHANGES}/marked.json`, '{ "steps": [ { "when": "an app with agents", "do": "Break.", "apply": "upgrade/apply/broken.mjs" } ] }\n');
    repo.run("build", "--version", "7.2.0", "--published", "none");
    r = repo.run("apply", "--from", "7.1.0", "--root", adopter);
    expect(r.rc, "a failing apply script stops apply").toBe(1);
    expect(count(r.err, 'apply stopped at 7.2.0 step "an app with agents": upgrade/apply/broken.mjs exited 3'), "naming the step").toBe(1);
    expect(repo.run("apply", "--from", "7.1.0").rc, "apply needs --root").toBe(1);
    repo.git("branch", "-q", "-f", "base", "main");
    repo.write(`${CHANGES}/marked.json`, '{ "steps": [ { "when": "every app", "do": "x", "apply": "../../../evil.mjs" } ] }\n');
    expect(count(repo.run("check", "--base", "base").err, 'apply "../../../evil.mjs" is not upgrade/apply/<slug>.mjs'), "an apply outside upgrade/apply/ is refused").toBe(1);
    repo.write(`${CHANGES}/marked.json`, '{ "steps": [ { "when": "every app", "do": "x", "apply": "upgrade/apply/absent.mjs" } ] }\n');
    expect(count(repo.run("check", "--base", "base").err, "marked: apply upgrade/apply/absent.mjs does not exist"), "an apply script the package lacks is refused").toBe(1);
  });
});

describe("the source delta", () => {
  // A route, capability or namespaced list entry a published package's shipped
  // source gains or drops is named by a change file the range adds, in the
  // place its kind needs. A repository of its own.
  const d = new Repo(t("delta"));
  d.write("packages/contracts/package.json", '{ "name": "@x/contracts", "files": ["bin", "upgrade"] }\n');
  d.write("packages/kit/package.json", '{ "name": "@x/kit", "files": ["dist"] }\n');
  d.write(
    "packages/kit/src/paths.ts",
    'export const SIGN_OUT_HOP_PATH = "/auth/sign-out";\nexport const ADMIN_PATH = "/admin";\nexport const ADMIN_PAGE_PATH = ADMIN_PATH;\nexport const ACTIONS = {\n  freeze: `${ADMIN_PAGE_PATH}/freeze`,\n} as const;\n',
  );
  d.write(
    "packages/kit/src/mount.ts",
    'import { ACTIONS, SIGN_OUT_HOP_PATH } from "./paths.js";\nexport function mount(app: any, registry: any) {\n  app.post("/auth/logout", () => {});\n  for (const action of Object.keys(ACTIONS)) app.post(ACTIONS[action], () => {});\n  registry.define({ name: "read_feed", title: "Read" });\n}\nexport const FEED_QUIET_ACTIONS: readonly string[] = [\n  "kernel.read_feed",\n];\nexport const PAGE_STATES = ["granted"];\n',
  );
  d.write("packages/contracts/upgrade/changes/base.json", '{ "none": "base" }\n');
  d.commit("base");
  d.git("tag", "dbase");
  const dcase = (name: string): void => d.branch(name, "dbase", true);
  const dnote = (json: string): void => d.write(`packages/contracts/upgrade/changes/${d.git("rev-parse", "--abbrev-ref", "HEAD")}.json`, `${json}\n`);
  const dcheck = () => d.run("check", "--base", "dbase");
  const MOUNT = "packages/kit/src/mount.ts";
  const LOGOUT = '  app.post("/auth/logout", () => {});\n';

  it("routes, through constants and objects, added or dropped", () => {
    dcase("hop");
    d.edit(MOUNT, (s) => s.replace(LOGOUT, `${LOGOUT}  app.get(SIGN_OUT_HOP_PATH, () => {});\n`));
    dnote('{ "steps": [ { "when": "an app on the kit", "do": "Nothing to change: the kit now serves GET /auth/sign-out." } ] }');
    let r = dcheck();
    expect(r.rc, "a route the kit gains, named only in a step's do, is refused").toBe(1);
    expect(count(r.err, "@x/kit: route added: GET /auth/sign-out"), "the refusal names the method and path through the constant").toBe(1);
    dnote('{ "steps": [ { "when": "an app on the kit that serves its own GET /auth/sign-out", "do": "Remove it: the kit answers it first." } ] }');
    expect(dcheck().rc, "a step whose when names the route covers it").toBe(0);
    d.commit("hop");
    expect(d.run("check", "--base", "dbase", "--head", "HEAD").rc, "the same range read between two commits passes").toBe(0);

    dcase("settings");
    d.edit("packages/kit/src/paths.ts", (s) => s.replace("  freeze: `${ADMIN_PAGE_PATH}/freeze`,\n", "  freeze: `${ADMIN_PAGE_PATH}/freeze`,\n  settings: `${ADMIN_PAGE_PATH}/settings`,\n"));
    dnote('{ "fixtures": [ { "what": "The theme buttons are on /admin/settings." } ] }');
    r = dcheck();
    expect(r.rc, "a route a constant object gains, its path named without the method, is refused").toBe(1);
    expect(count(r.err, "route added: POST /admin/settings"), "the refusal reads the route through the object and the alias").toBe(1);
    dnote('{ "fixtures": [ { "what": "A route walk meets POST /admin/settings, which answers an HTML page." } ] }');
    expect(dcheck().rc, "a fixtures entry naming the method and path covers it").toBe(0);

    dcase("gone");
    d.edit(MOUNT, (s) => s.replace(LOGOUT, ""));
    dnote('{ "none": "nothing" }');
    expect(count(dcheck().err, "route removed: POST /auth/logout"), "a route dropped is refused too").toBe(1);
  });

  it("namespaced list entries and capabilities", () => {
    dcase("quiet");
    d.edit(MOUNT, (s) => s.replace('  "kernel.read_feed",\n', '  "kernel.read_feed",\n  "kernel.search_people",\n').replace('["granted"]', '["granted", "screenGranted"]'));
    dnote('{ "steps": [ { "when": "every app", "do": "The people search page is new (search_people)." } ] }');
    let r = dcheck();
    expect(r.rc, "a namespaced list entry named only by its bare name is refused").toBe(1);
    expect(count(r.err, "list entry added: FEED_QUIET_ACTIONS kernel.search_people"), "the refusal names the list and the entry").toBe(1);
    expect(count(r.err, "screenGranted"), "a list entry that is no namespaced name is not adopter-visible").toBe(0);
    dnote('{ "none": "The people view leaves out kernel.search_people; a kernel passing its own quiet list adds it." }');
    expect(dcheck().rc, "any change file naming the entry covers it").toBe(0);

    dcase("capability");
    const define = '  registry.define({ name: "read_feed", title: "Read" });\n';
    d.edit(MOUNT, (s) => s.replace(define, `${define}  registry.define({ name: "read_addresses", title: "Read" });\n`));
    dnote('{ "exports": [ { "package": "@x/kit", "name": "read_addresses", "change": "added" } ] }');
    expect(count(dcheck().err, "capability added: read_addresses"), "a capability named outside a step is refused").toBe(1);
    dnote('{ "steps": [ { "when": "a kernel that commits a capability snapshot", "do": "Regenerate it: it gains read_addresses." } ] }');
    expect(dcheck().rc, "a step naming the capability covers it").toBe(0);

    dcase("test-only");
    d.write("packages/kit/test/routes.test.ts", 'app.get("/only-in-a-test", () => {});\n');
    dnote('{ "none": "a test" }');
    r = dcheck();
    expect(r.rc, "a route in a test file is no delta").toBe(0);
  });

  it("delta --version: publish's check over the release, from the stable before it", () => {
    d.branch("main", "main", true);
    d.git("tag", "v1.0.0");
    d.edit(MOUNT, (s) => s.replace(LOGOUT, `${LOGOUT}  app.get("/auth/sign-out", () => {});\n`));
    d.write("packages/contracts/upgrade/changes/hop.json", '{ "steps": [ { "when": "an app on the kit", "do": "The kit serves GET /auth/sign-out." } ] }\n');
    d.commit("release-hop");
    const r = d.run("delta", "--version", "1.1.0");
    expect(r.rc, "an uncovered route since the last stable is refused").toBe(1);
    expect(count(r.err, "v1.0.0...HEAD"), "the refusal names the range from the stable").toBe(1);
    d.write("packages/contracts/upgrade/changes/hop-walk.json", '{ "fixtures": [ { "what": "A route walk meets GET /auth/sign-out." } ] }\n');
    d.commit("release-hop-walk");
    expect(d.run("delta", "--version", "1.1.0").rc, "a change file added since the stable covers it").toBe(0);
    expect(d.run("delta", "--version", "1.0.0").rc, "no stable below the version holds nothing").toBe(0);
  });
});
