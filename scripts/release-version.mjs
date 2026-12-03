#!/usr/bin/env node
// scripts/release-version.mjs next --major <n> [--at <commit>]: the stable
// release a push to main publishes (publish.yml, WF-29), read from this
// repository's tags, as `version=` and `reused=` lines for $GITHUB_OUTPUT.
// Stdlib only.
//
// The version is `<major>.<n>.0`: n is the newest stable v<major>.<m>.0's m
// plus one, 0 when the major has no stable yet. A commit that already carries
// a stable tag of the major keeps that version (`reused=true`), so a rerun
// publishes nothing new.
//
// Exit 0: done. 2: a usage error.

import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

const STABLE = /^v?(\d+)\.(\d+)\.(\d+)$/;

const stop = (code, message) => {
  process.stderr.write(`release-version: ${message}\n`);
  process.exit(code);
};

const git = (...args) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const lines = (text) => (text ?? "").split("\n").map((line) => line.trim()).filter(Boolean);

/** The minors of `major` that a stable `v<major>.<m>.0` tag in `tags` holds. */
const minorsOf = (major, tags) =>
  tags
    .map((tag) => STABLE.exec(tag))
    .filter((m) => m && Number(m[1]) === major && m[3] === "0")
    .map((m) => Number(m[2]));

/** The next stable of `major` from a tag list: one minor above the newest, or `<major>.0.0`. */
export const nextStable = (major, tags) => {
  const minors = minorsOf(major, tags);
  return `${major}.${minors.length === 0 ? 0 : Math.max(...minors) + 1}.0`;
};

/** The stable of `major` a commit already carries (its newest), or null; `pointing` lists the commit's tags. */
export const carriedStable = (major, pointing) => {
  const minors = minorsOf(major, pointing);
  return minors.length === 0 ? null : `${major}.${Math.max(...minors)}.0`;
};

const main = (argv) => {
  const [command, ...rest] = argv;
  const options = {};
  for (let i = 0; i < rest.length; i += 2) {
    const [flag, value] = [rest[i], rest[i + 1]];
    if (!flag?.startsWith("--") || value === undefined) stop(2, `${flag ?? "an option"} needs a value`);
    options[flag.slice(2)] = value;
  }
  if (command !== "next" || !/^\d+$/.test(options.major ?? "")) stop(2, "usage: release-version.mjs next --major <n> [--at <commit>]");
  const major = Number(options.major);
  const carried = carriedStable(major, lines(git("tag", "--points-at", options.at ?? "HEAD")));
  const version = carried ?? nextStable(major, lines(git("tag", "--list", "v*")));
  process.stdout.write(`version=${version}\nreused=${carried ? "true" : "false"}\n`);
};

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) main(process.argv.slice(2));
