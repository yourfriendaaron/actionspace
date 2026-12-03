#!/usr/bin/env node
/**
 * TEMPLATE — write a committed capability-registry snapshot and its surface
 * matrix (`CAP-14`, `CAP-15`; `ADOPTION.md` Week 2+: App #1). Copy it to
 * `scripts/` or run it in place after the app builds; node cannot read
 * TypeScript, so name the BUILT module:
 *
 *   node templates/registry-snapshot.mjs \
 *     apps/<app>/dist/capabilities/index.js registry \
 *     apps/<app>/capability-snapshot.json apps/<app>/surface-matrix.json
 *
 * Arguments: the module exporting the registry, its export name (`registry` by
 * convention), the snapshot path, and optionally the surface-matrix path. The
 * registry must be exported by name, not only through a factory.
 *
 * The snapshot is `registry.serialize()`; the matrix is
 * `registry.surfaceMatrix()`: one row per capability, one cell per surface,
 * each cell whether the surface is offered and the fact that decided it. A
 * registry with no `surfaceMatrix` cannot fill a matrix path, and the run
 * exits 2 before writing either file.
 *
 * The snapshot records the app's compatibility level as `compat_level` on
 * every row (`CAP-14`). The app sets it once at composition with
 * `registry.setCompatLevel(n)`; the default is 1. A breaking capability change
 * (`API-15`) raises it in the same pull request, and
 * `checkCompatibilityLevel` refuses an unchanged level beside the delta.
 *
 * Writes with the pack's `stableStringify` (keys sorted by code point at every
 * level) because the diff test compares bytes against exactly that output.
 */
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { stableStringify } from "@yourfriendaaron/conformance";

const USAGE =
  "usage: node registry-snapshot.mjs <registry-module> <export-name> <snapshot-path> [<matrix-path>]";

const [modulePath, exportName, snapshotPath, matrixPath] = process.argv.slice(2);
if (modulePath === undefined || exportName === undefined || snapshotPath === undefined) {
  process.stderr.write(`${USAGE}\n`);
  process.exit(2);
}

const module = await import(pathToFileURL(resolve(modulePath)).href);
const registry = module[exportName];
if (registry === undefined || typeof registry.serialize !== "function") {
  process.stderr.write(
    `registry-snapshot: ${modulePath} does not export a Registry as "${exportName}"\n`,
  );
  process.exit(2);
}
if (matrixPath !== undefined && typeof registry.surfaceMatrix !== "function") {
  process.stderr.write(
    `registry-snapshot: the Registry exported as "${exportName}" has no surfaceMatrix(); ` +
      "upgrade @yourfriendaaron/capability to a version that derives surfaces from facts, " +
      "or omit <matrix-path>\n",
  );
  process.exit(2);
}

await writeFile(resolve(snapshotPath), stableStringify(registry.serialize()));
process.stdout.write(`registry-snapshot: wrote ${snapshotPath}\n`);
if (matrixPath !== undefined) {
  await writeFile(resolve(matrixPath), stableStringify(registry.surfaceMatrix()));
  process.stdout.write(`registry-snapshot: wrote ${matrixPath}\n`);
}
