#!/usr/bin/env node
// Which stories a change can move, for CI's visual step. Reads the changed
// files (repo-relative, one per line) on stdin and the Storybook build's
// module graph (`storybook build --stats-json`, `preview-stats.json`) and
// story index (`storybook-static/index.json`), and prints `all`, or the ids of
// the stories to run, one per line (nothing: no story can move).
//
// - A file the build read selects the stories whose story file reaches it by
//   its importers; one the preview reaches (decorators, the stylesheets'
//   entry, the provider) moves every story, so it selects all.
// - A design-system file the build did not read (a Sass partial, a spec, a
//   baseline, Storybook's own config) selects all, and so does a file the
//   visual specs import, transitively: it changes the check over every
//   story. So do the toolchain files the tier runs on.
// - Any other file the build did not read moves no story.
// Exit: 0 answered, 2 usage error.

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, normalize, relative } from "node:path";
import { fileURLToPath } from "node:url";

const PROGRAM = "visual-stories";
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/** Files outside the graph the whole tier runs on. */
const TOOLCHAIN = /^(scripts\/(pinned-browser|visual-stories)\.mjs|pnpm-lock\.yaml|pnpm-workspace\.yaml|(.*\/)?package\.json|\.nvmrc|\.github\/workflows\/ci\.yml)$/;
const PREVIEW = /^\.\/\.storybook\/preview\.[jt]sx?$/;
const STORY_FILE = /\.stories\.[jt]sx?$/;

const [statsPath, indexPath] = process.argv.slice(2);
if (statsPath === undefined || indexPath === undefined) {
  process.stderr.write(`usage: ${PROGRAM} <preview-stats.json> <index.json> < changed-files\n`);
  process.exit(2);
}
/** The design system, repo-relative: the graph names a module relative to it. */
const pkg = join("packages", "design-system");

/** A repo-relative path as the graph names it: `./src/x.tsx`, `./../capability/src/y.ts`. */
const graphName = (file) => `./${relative(pkg, file)}`;

/** Every repo-relative file the visual specs import, followed through relative imports. */
function specImports() {
  const dir = join(pkg, "test", "visual");
  const seen = new Set();
  const queue = readdirSync(join(ROOT, dir))
    .filter((name) => /\.[cm]?[jt]sx?$/.test(name))
    .map((name) => join(dir, name));
  while (queue.length > 0) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    const text = readFileSync(join(ROOT, file), "utf8");
    // A type-only import is erased before the specs run, so it carries nothing into them.
    for (const [, typeOnly, spec] of text.matchAll(/^\s*(?:import|export)(\s+type\b)?[^;]*?["'](\.{1,2}\/[^"']+)["']/gm)) {
      if (typeOnly !== undefined) continue;
      const base = normalize(join(dirname(file), spec));
      const found = [base, base.replace(/\.js$/, ".ts"), base.replace(/\.js$/, ".tsx"), base.replace(/\.mjs$/, ".mts")].find(
        (candidate) => existsSync(join(ROOT, candidate)),
      );
      if (found !== undefined) queue.push(found);
    }
  }
  return seen;
}

const stats = JSON.parse(readFileSync(statsPath, "utf8"));
const index = JSON.parse(readFileSync(indexPath, "utf8"));
const importers = new Map(stats.modules.map((m) => [m.name, (m.reasons ?? []).map((r) => r.moduleName)]));
const storiesOf = new Map();
for (const entry of Object.values(index.entries)) {
  if (entry.type !== "story") continue;
  storiesOf.set(entry.importPath, [...(storiesOf.get(entry.importPath) ?? []), entry.id]);
}
const specs = specImports();

const changed = readFileSync(0, "utf8").split("\n").filter((line) => line !== "");
const selected = new Set();
let all = false;
for (const file of changed) {
  const inPackage = !relative(pkg, file).startsWith("..");
  const name = graphName(file);
  if (TOOLCHAIN.test(file) || specs.has(file)) {
    all = true;
    break;
  }
  if (!importers.has(name)) {
    if (inPackage) {
      all = true;
      break;
    }
    continue;
  }
  // Up the importers from the changed file: a story file is an end, the preview is all of them.
  const seen = new Set([name]);
  const queue = [name];
  while (queue.length > 0 && !all) {
    const at = queue.pop();
    if (PREVIEW.test(at)) all = true;
    else if (STORY_FILE.test(at)) for (const id of storiesOf.get(at) ?? []) selected.add(id);
    else
      for (const by of importers.get(at) ?? []) {
        if (!seen.has(by)) {
          seen.add(by);
          queue.push(by);
        }
      }
  }
  if (all) break;
}
process.stdout.write(all ? "all\n" : [...selected].sort().map((id) => `${id}\n`).join(""));
