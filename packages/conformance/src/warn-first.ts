/**
 * The warn-first inputs an adopter's tree holds (`WF-19a`): the installed
 * contracts version and the exempt ids its shipped upgrade manifests list. One
 * read, used by the pack's own flat config, the repository check and the
 * lint-config guard, so the three agree on which rules may warn.
 */

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { compareVersions, warnFirstExempt } from "./severity.js";
import type { WarnFirstExempt, WarnFirstManifest } from "./severity.js";

/** The pack's rule namespace, as `eslint/index.ts` holds it (that module imports this one). */
const PLUGIN_NAMESPACE = "actionspace";

export interface WarnFirst {
  installed: string;
  exempt: WarnFirstExempt[];
}

/**
 * Reads `@yourfriendaaron/contracts` as `root` resolves it: its version and
 * the `upgrade/<version>.json` manifests it ships. Undefined when the package
 * or its version is not found, so a caller keeps every rule at error. A bare
 * lint-rule id, as older manifests write it, is read as the pack's own rule.
 * A workspace or candidate pack (major 0, `0.0.0+candidate.<id>`) is the
 * version its newest manifest releases, the one being built; with no manifest
 * it is undefined.
 */
export function readWarnFirst(root: string): WarnFirst | undefined {
  let dir: string;
  try {
    dir = dirname(createRequire(join(root, "noop.js")).resolve("@yourfriendaaron/contracts/package.json"));
  } catch {
    return undefined;
  }
  let version: unknown;
  try {
    version = (JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { version?: unknown }).version;
  } catch {
    return undefined;
  }
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+/.test(version)) return undefined;
  let installed = version;
  const upgrade = join(dir, "upgrade");
  if (!existsSync(upgrade)) return { installed, exempt: [] };
  let names: string[];
  try {
    names = readdirSync(upgrade).filter((entry) => entry.endsWith(".json"));
  } catch {
    // An upgrade/ that cannot be read (a file, an unreadable directory)
    // exempts nothing: every rule stays at error.
    return undefined;
  }
  const manifests: WarnFirstManifest[] = [];
  for (const name of names) {
    try {
      const manifest = JSON.parse(readFileSync(join(upgrade, name), "utf8")) as WarnFirstManifest;
      if (typeof manifest.release === "string") manifests.push(manifest);
    } catch {
      // An unreadable manifest exempts nothing: its rules stay at error.
      continue;
    }
  }
  if (/^0\./.test(installed)) {
    const releases = manifests.map((manifest) => manifest.release).filter((release) => /^[1-9]\d*\.\d+\.\d+/.test(release));
    if (releases.length === 0) return undefined;
    installed = releases.reduce((a, b) => (compareVersions(a, b) >= 0 ? a : b));
  }
  const exempt = warnFirstExempt(manifests.map((manifest) => ({
    ...manifest,
    goes_red: (manifest.goes_red ?? []).map((entry) =>
      entry.kind === "lint-rule" && !entry.id.includes("/") ? { ...entry, id: `${PLUGIN_NAMESPACE}/${entry.id}` } : entry,
    ),
  })));
  return { installed, exempt };
}
