/**
 * Every peer range a published package declares is one caret, `^` a floor
 * chosen on purpose, and admits the version this workspace tests on, so an
 * adopter on what actionspace ran is inside the range. That version is an
 * exact devDependency pin in the package's own manifest, which the lockfile
 * resolves to itself. Renovate moves the pin and never the range
 * (renovate.json): a pin update inside the caret leaves the range true, and
 * one that leaves it (a new major) goes red here until someone sets the new
 * floor. An `||` alternative would admit a major no tier runs. The
 * `typescript` range also admits the root's TS 6 wrapper, on its own release
 * line, which an adopter's `typescript` key may install in place of the
 * compiler.
 * A workspace peer is `workspace:^`, which publish writes as `^` the release's
 * own version; every package releases at that one version.
 *
 * The upgrade manifest's build writes the adopter's step for each raised floor
 * (packages/contracts/bin/upgrade-manifest.mjs).
 */

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const EXACT = /^\d+\.\d+\.\d+$/;

interface Manifest {
  name: string;
  private?: boolean;
  peerDependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

const lockfile = readFileSync(join(REPO, "pnpm-lock.yaml"), "utf8");
const unquote = (value: string) => value.trim().replace(/^'(.*)'$/, "$1");

/** Each importer's devDependencies, name to resolved version, from the lockfile's importers block. */
const lockedDevDependencies = (): Map<string, Map<string, string>> => {
  // The lockfile holds the config dependencies' document first; the
  // workspace's importers are the last block, ended by `packages:`.
  const start = lockfile.lastIndexOf("\nimporters:\n");
  const end = lockfile.indexOf("\npackages:\n", start);
  const importers = new Map<string, Map<string, string>>();
  let importer: Map<string, string> | undefined;
  let section = "";
  let dependency = "";
  for (const line of lockfile.slice(start, end === -1 ? undefined : end).split("\n")) {
    if (/^ {2}\S/.test(line)) {
      importer = new Map();
      importers.set(unquote(line).replace(/:( \{\})?$/, ""), importer);
    } else if (/^ {4}\S/.test(line)) {
      section = line.trim().replace(/:$/, "");
    } else if (/^ {6}\S/.test(line)) {
      dependency = unquote(line.trim().replace(/:$/, ""));
    } else if (/^ {8}version: /.test(line) && importer && section === "devDependencies") {
      // `1.2.3(peer@x)` is 1.2.3; an alias, `@scope/real@1.2.3`, is the aliased version.
      const version = unquote(line.slice("        version: ".length)).replace(/\(.*$/, "");
      importer.set(dependency, version.slice(version.lastIndexOf("@") + 1));
    }
  }
  return importers;
};

const locked = lockedDevDependencies();

const published = readdirSync(join(REPO, "packages"))
  .map((dir) => ({ dir, path: join(REPO, "packages", dir, "package.json") }))
  .filter(({ path }) => existsSync(path))
  .map(({ dir, path }) => ({ dir, manifest: JSON.parse(readFileSync(path, "utf8")) as Manifest }))
  .filter(({ manifest }) => !manifest.private);

/** Whether `^floor` admits `version`: the same major, and not below the floor. */
const caretAdmits = (floor: string, version: string): boolean => {
  const [a, b] = [floor, version].map((one) => one.split(".").map(Number)) as [number[], number[]];
  if (a[0] !== b[0]) return false;
  const index = a.findIndex((part, at) => part !== b[at]);
  return index === -1 || (a[index] as number) < (b[index] as number);
};

const peers = published.flatMap(({ dir, manifest }) =>
  Object.entries(manifest.peerDependencies ?? {}).map(([peer, range]) => ({ dir, manifest, peer, range })),
);

describe("every published peer's floor", () => {
  it("reads the lockfile's importers and finds peers to hold", () => {
    expect(locked.get(".")?.size).toBeGreaterThan(0);
    expect(peers.length).toBeGreaterThan(10);
  });

  for (const { dir, manifest, peer, range } of peers) {
    it(`${manifest.name}: ${peer}`, () => {
      if (peer.startsWith("@yourfriendaaron/")) {
        expect(range, "a workspace peer publishes as ^ the release's version").toBe("workspace:^");
        return;
      }
      const pin = manifest.devDependencies?.[peer];
      expect(pin, `${peer} is an exact devDependency of packages/${dir}, so lock file maintenance cannot move it`).toMatch(EXACT);
      expect(locked.get(`packages/${dir}`)?.get(peer), "the lockfile resolves the pin").toBe(pin);
      expect(range, `the ${peer} range is one caret`).toMatch(/^\^\d+\.\d+\.\d+$/);
      const installed = peer === "typescript" ? [String(pin), String(locked.get(".")?.get("typescript"))] : [String(pin)];
      for (const version of installed) {
        expect(caretAdmits(range.slice(1), version), `${range} admits the ${peer} ${version} the workspace runs`).toBe(true);
      }
    });
  }

  it("is one Renovate rule's to pin", () => {
    const renovate = JSON.parse(readFileSync(join(REPO, "renovate.json"), "utf8")) as {
      packageRules: { matchDepTypes?: string[]; matchFileNames?: string[]; matchPackageNames?: string[]; rangeStrategy?: string }[];
    };
    const rule = renovate.packageRules.find(
      (entry) => entry.rangeStrategy === "pin" && entry.matchDepTypes?.includes("devDependencies") && entry.matchFileNames?.includes("packages/*/package.json"),
    );
    const names = [...new Set(peers.map(({ peer }) => peer).filter((peer) => !peer.startsWith("@yourfriendaaron/")))].sort();
    expect([...(rule?.matchPackageNames ?? [])].sort()).toEqual(names);
  });
});

/** Every package's manifest, private ones included: kernel-fixture pins the same peers its tests build against. */
const FIELDS = ["dependencies", "devDependencies", "optionalDependencies"] as const;
const everyManifest = readdirSync(join(REPO, "packages"))
  .map((dir) => ({ file: `packages/${dir}/package.json`, path: join(REPO, "packages", dir, "package.json") }))
  .filter(({ path }) => existsSync(path))
  .map(({ file, path }) => ({ file, manifest: JSON.parse(readFileSync(path, "utf8")) as Manifest & Record<(typeof FIELDS)[number], Record<string, string> | undefined> }));

describe("every copy of a pinned peer", () => {
  const renovate = JSON.parse(readFileSync(join(REPO, "renovate.json"), "utf8")) as {
    packageRules: { matchDepTypes?: string[]; matchFileNames?: string[]; matchPackageNames?: string[]; matchCurrentValue?: string; rangeStrategy?: string }[];
  };
  const rule = renovate.packageRules.find((entry) => entry.rangeStrategy === "pin" && entry.matchFileNames?.includes("packages/*/package.json"));
  const listed = new Set(rule?.matchPackageNames ?? []);
  const currentValue = (value: string): boolean => {
    const pattern = rule?.matchCurrentValue;
    if (pattern === undefined) return true;
    if (!pattern.startsWith("/") || !pattern.endsWith("/")) throw new Error(`matchCurrentValue ${pattern} is not a regex this test reads`);
    return new RegExp(pattern.slice(1, -1)).test(value);
  };
  const copies = everyManifest.flatMap(({ file, manifest }) =>
    FIELDS.flatMap((field) =>
      Object.entries(manifest[field] ?? {})
        .filter(([name]) => listed.has(name))
        .map(([name, value]) => ({ file, field, name, value, published: !manifest.private })),
    ),
  );

  it("finds the copies to hold", () => {
    expect(copies.some(({ file, name }) => file === "packages/kernel-fixture/package.json" && name === "hono")).toBe(true);
  });

  for (const { file, field, name, value, published } of copies) {
    it(`${file} ${field} ${name}`, () => {
      if (published && field !== "devDependencies") {
        // A published runtime dependency is a range adopters resolve; it is not a pin.
        expect(value, `${name} in ${file} ${field} is a range or covered as a pin`).not.toMatch(EXACT);
        return;
      }
      // A range here would be pinned off the lockfile while its siblings move, splitting the type tree.
      expect(value, `${name} is pinned exactly in ${file} ${field}`).toMatch(EXACT);
      expect(rule?.matchDepTypes, `the pin rule reads ${field}`).toContain(field);
      expect(currentValue(value), `the pin rule's matchCurrentValue takes ${value}`).toBe(true);
    });
  }

  it("is one version per package, so one type tree builds", () => {
    const versions = new Map<string, Set<string>>();
    for (const { name, value } of copies.filter(({ value }) => EXACT.test(value))) versions.set(name, (versions.get(name) ?? new Set()).add(value));
    const split = [...versions].filter(([, set]) => set.size > 1).map(([name, set]) => `${name}: ${[...set].join(", ")}`);
    expect(split).toEqual([]);
  });

  it("reads a split: a range beside the pins fails", () => {
    expect(EXACT.test("^4")).toBe(false);
    expect(currentValue("^4")).toBe(false);
  });
});

describe("one TypeScript", () => {
  it("runs the conformance pack's typescript floor in the pack's tests and under the root's TS 6 wrapper", () => {
    const conformance = published.find(({ dir }) => dir === "conformance")!.manifest;
    const pin = conformance.devDependencies?.typescript;
    expect(pin).toMatch(EXACT);
    // The root's `typescript` key is the TS 6 wrapper, a shim with its own
    // release line: it runs whatever compiler the override pins, so its own
    // version only has to be a TypeScript 6. Holding it equal to the pin
    // would leave every compiler release red until the wrapper republishes.
    const wrapper = locked.get(".")?.get("typescript");
    expect(wrapper?.split(".")[0], "the root's @typescript/typescript6 is a TypeScript 6").toBe(String(pin).split(".")[0]);
    expect(lockfile, "the override pins the compiler the wrapper runs").toContain(`'@typescript/typescript6>@typescript/old': npm:typescript@${String(pin)}`);
    const sixes = [...new Set([...lockfile.matchAll(/^ {2}typescript@(6\.\d+\.\d+):/gm)].map((match) => match[1]))];
    expect(sixes, "one TypeScript 6 in the tree").toEqual([pin]);
  });
});
