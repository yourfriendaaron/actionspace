/**
 * A stand-in for `buildAppUi`'s output, for a test that renders a page
 * through `renderShellHtml` (directly, or by loading a signed-in page as
 * `expectSignInJourney` does) in a run where the UI is not built: a unit
 * tier that runs before the build, or a clean checkout.
 */

import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const made = new Set<string>();

/** The face the stand-in lists for the first paint, as `buildAppUi` lists IBM Plex Sans. */
const FIXTURE_FONT = "IBMPlexSans-Regular.woff2";

function removeMade(): void {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
  made.clear();
}

/** `app.` and the first 12 hex of the bytes' sha256, as `buildAppUi` names a file. */
function hashedName(body: string, extension: "js" | "css"): string {
  return `app.${createHash("sha256").update(body).digest("hex").slice(0, 12)}.${extension}`;
}

/**
 * A new directory holding one `app.<12 hex>.js`, one `app.<12 hex>.css`
 * and, under `fonts/`, the first-paint list naming the one (empty) face it
 * writes beside it, so the page preloads a font as a built one does, as a
 * file URL: pass it as the `distDir` the app's page hands
 * `renderShellHtml` (and `uiAsset`). The directory is under the OS temp
 * directory and is removed when the process exits.
 */
export function fixtureUiBuild(): URL {
  const dir = mkdtempSync(join(tmpdir(), "fixture-ui-build-"));
  if (made.size === 0) process.once("exit", removeMade);
  made.add(dir);
  const script = "export {};\n";
  const stylesheet = ":root{}\n";
  writeFileSync(join(dir, hashedName(script, "js")), script);
  writeFileSync(join(dir, hashedName(stylesheet, "css")), stylesheet);
  mkdirSync(join(dir, "fonts"));
  writeFileSync(join(dir, "fonts", FIXTURE_FONT), "");
  writeFileSync(join(dir, "fonts", "first-paint.json"), `${JSON.stringify([FIXTURE_FONT])}\n`);
  return pathToFileURL(`${dir}/`);
}
