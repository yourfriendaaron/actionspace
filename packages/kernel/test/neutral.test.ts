/**
 * The package names no host or tenant (the epic's neutrality constraint): no
 * client, app, identity-provider or cloud name in its source. A live
 * identifier a host needs is a parameter its composition passes. An adapter
 * under `adapters/` names its own vendor, and still no host or tenant. The
 * stylesheets the package ships beside its build hold to the same rule.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC = fileURLToPath(new URL("../src", import.meta.url));
const SCHEMA_DIRS = ["../migrations", "../baseline"].map((dir) => fileURLToPath(new URL(dir, import.meta.url)));
const STYLES = fileURLToPath(new URL("../styles", import.meta.url));
const PACKAGE = fileURLToPath(new URL("..", import.meta.url));

/**
 * The one host value the schema still carries: the baseline is compared byte
 * for byte with the schema it adopts, whose two association checks admit one
 * app, so the baseline and its description keep them, and
 * `0004_app_name_checks.sql` drops both.
 */
const ADOPTED_HOST_VALUES = [
  "baseline/0001_kernel_baseline.objects.json: \"definition\": \"CHECK ((app_name = 'desk'::text))\"",
  "baseline/0001_kernel_baseline.objects.json: \"definition\": \"CHECK ((app_name = 'desk'::text))\"",
  "migrations/0001_kernel_baseline.sql: CONSTRAINT ck_service_app_binding_app CHECK ((app_name = 'desk'::text))",
  "migrations/0001_kernel_baseline.sql: CONSTRAINT ck_spend_policy_sync_app CHECK ((app_name = 'desk'::text))",
];
// `entra(?!nce)`: Microsoft Entra, not the motion curve `entrance` a stylesheet names.
const HOST_NAMES = /\bdesk|entra(?!nce)|azure/i;
const ADAPTER_HOST_NAMES = /\bdesk/i;
const ADAPTERS = join(SRC, "adapters");

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? files(join(dir, entry.name)) : [join(dir, entry.name)],
  );
}

describe("the kernel package's source", () => {
  it("names no host or tenant", () => {
    const named = files(SRC).flatMap((file) => {
      const names = file.startsWith(`${ADAPTERS}/`) ? ADAPTER_HOST_NAMES : HOST_NAMES;
      return readFileSync(file, "utf8")
        .split("\n")
        .flatMap((line, index) => (names.test(line) ? [`${relative(SRC, file)}:${index + 1}: ${line.trim()}`] : []));
    });
    expect(named).toEqual([]);
  });
});

describe("the kernel package's schema", () => {
  it("names no host or tenant beyond the two checks it adopts and then drops", () => {
    const named = SCHEMA_DIRS.flatMap(files).flatMap((file) =>
      readFileSync(file, "utf8")
        .split("\n")
        .flatMap((line) => (HOST_NAMES.test(line) ? [`${relative(PACKAGE, file)}: ${line.trim()}`] : [])),
    );
    expect(named.sort()).toEqual([...ADOPTED_HOST_VALUES].sort());
  });
});

describe("the kernel package's stylesheets", () => {
  it("name no host or tenant", () => {
    const sheets = files(STYLES);
    expect(sheets.length).toBeGreaterThan(0);
    const named = sheets.flatMap((file) =>
      readFileSync(file, "utf8")
        .split("\n")
        .flatMap((line, index) => (HOST_NAMES.test(line) ? [`${relative(PACKAGE, file)}:${index + 1}: ${line.trim()}`] : [])),
    );
    expect(named).toEqual([]);
  });
});
