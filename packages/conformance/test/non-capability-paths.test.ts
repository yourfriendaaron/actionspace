/**
 * `checkUnauthenticatedRoutes` (`SEC-01a`) and the table reader it shares
 * with the `no-hand-mounted-surface` option.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { HAND_MOUNT_RULE, checkUnauthenticatedRoutes, nonCapabilityPaths, nonCapabilityRows } from "../src/index.js";
import { expectCites } from "./corpus.js";

const README = readFileSync(fileURLToPath(new URL("./fixtures/hand-mounted/apps/scratch/README.md", import.meta.url)), "utf8");
const table = (...rows: string[]): string => ["# desk", "## Non-capability paths", "| Path | Auth | Purpose |", "| --- | --- | --- |", ...rows, "## Next", "| `/not` | none | Another section's table. |"].join("\n");
const entry = (options: object = {}, severity: unknown = "error"): unknown[] => [severity, options];
const FILE = "apps/desk/src/surfaces/rest.ts";
/** The app's one surface file under a lint entry; no entry where none is given. */
const kinds = (readme: string | undefined, registered?: unknown, file = FILE): string[] =>
  checkUnauthenticatedRoutes({ app: "desk", readme, surfaces: [{ file, registered }] }).findings.map((finding) => finding.kind);

describe("the app's Non-capability paths table", () => {
  it("reads each row under the heading, and nothing under another", () => {
    expect(nonCapabilityRows(README)).toEqual([
      { path: "/mcp", auth: "kernel JWT (`MCP-06`)", reason: "Transport for the generated agent surface." },
      { path: "/hooks/billing", auth: "signed payload", reason: "The billing vendor's webhook; the signature is verified before the body is read." },
    ]);
    expect(nonCapabilityRows("# desk\n\nNo table.\n")).toEqual([]);
    expect(nonCapabilityRows(table("| `/mcp` | kernel JWT | Transport. |")).map((row) => row.path)).toEqual(["/mcp"]);
  });

  it("feeds the lint option each path with its reason", () => {
    expect(nonCapabilityPaths(README)).toEqual([
      { path: "/mcp", reason: "Transport for the generated agent surface." },
      { path: "/hooks/billing", reason: "The billing vendor's webhook; the signature is verified before the body is read." },
    ]);
  });

  it("refuses to feed the option a row the lint could not hold a route to, naming the file and the rule", () => {
    expect(() => nonCapabilityPaths(table("| The webhook | none | Signed. |"), "apps/desk/README.md")).toThrow(/apps\/desk\/README\.md.*SEC-01a \(/s);
    expect(() => nonCapabilityPaths(table("| `/hooks` | none | |"))).toThrow(/no reason.*SEC-01a \(/s);
  });
});

describe("checkUnauthenticatedRoutes", () => {
  it("passes an app with no surface file, and one whose lint option is its table", () => {
    expect(checkUnauthenticatedRoutes({ app: "desk", readme: undefined, surfaces: [] }).ok).toBe(true);
    expect(kinds("# desk\n", entry())).toEqual([]);
    expect(kinds(README, entry({ allow: nonCapabilityPaths(README) }))).toEqual([]);
    // The contract's own three paths need no row.
    expect(kinds("# desk\n", entry({ allow: [{ path: "/health", reason: "Liveness." }] }, 2))).toEqual([]);
  });

  it.each([
    ["a row that is not one literal path", table("| The webhooks | none | Signed. |")],
    ["two paths in one row", table("| `/a`, `/b` | none | Static. |")],
    ["a row with no auth", table("| `/hooks` |  | Signed payload. |")],
    ["a row with no reason", table("| `/hooks` | none | |")],
    ["a wildcard row", table("| `/hooks/*` | signed payload | Every vendor's webhook. |")],
    ["a parameterised row", table("| `/hooks/:vendor` | signed payload | Every vendor's webhook. |")],
    ["a braced parameter", table("| `/hooks/{vendor}` | signed payload | Every vendor's webhook. |")],
    ["a row where a route is a capability", table("| `/v1/firms/export` | kernel JWT | Export. |")],
    ["a wildcard over every capability", table("| `/v1/*` | kernel JWT | Everything else. |")],
    ["a later version's prefix", table("| `/v2/firms` | kernel JWT | The new list. |")],
  ])("fails %s", (_label, readme) => {
    const verdict = checkUnauthenticatedRoutes({ app: "desk", readme, surfaces: [] });
    expect(verdict.findings.map((finding) => finding.kind)).toEqual(["row"]);
    expect(verdict.findings[0]?.message).toContain('apps/desk/README.md "Non-capability paths"');
    expectCites(verdict.report, "row", ["SEC-01a"]);
    expect(() => nonCapabilityPaths(readme)).toThrow(/SEC-01a \(/);
  });

  it("reads no row inside an HTML comment", () => {
    const commented = table("<!--", "| `/debug` | none | Internal. |", "-->", "| `/mcp` | kernel JWT | Transport. |", "<!-- | `/admin` | none | Internal. | -->");
    expect(nonCapabilityRows(commented).map((row) => row.path)).toEqual(["/mcp"]);
    expect(kinds(commented, entry({ allow: [{ path: "/debug", reason: "Internal." }] }))).toEqual(["unlisted_path"]);
    expect(nonCapabilityRows(table("<!-- unclosed", "| `/debug` | none | Internal. |"))).toEqual([]);
  });

  it("fails a path the lint allows that no table names", () => {
    const verdict = checkUnauthenticatedRoutes({ app: "desk", readme: README, surfaces: [{ file: FILE, registered: entry({ allow: [{ path: "/debug", reason: "Internal." }] }) }] });
    expect(verdict.findings.map((finding) => finding.kind)).toEqual(["unlisted_path"]);
    expect(verdict.report).toContain("/debug");
    expectCites(verdict.report, "unlisted", ["SEC-01a"]);
    expect(kinds(README, entry({ allow: [{ reason: "No path." }] }))).toEqual(["unlisted_path"]);
  });

  it("fails a surface file the rule does not read at error", () => {
    // No entry resolved, the rule off or lowered, a surfaces glob that leaves the file out.
    expect(kinds(README, undefined)).toEqual(["unread_surface"]);
    expect(kinds(README, entry({}, "warn"))).toEqual(["unread_surface"]);
    expect(kinds(README, "off")).toEqual(["unread_surface"]);
    expect(kinds(README, entry({ surfaces: ["apps/ledger/src/surfaces/**"] }))).toEqual(["unread_surface"]);
    expect(kinds(README, entry({ surfaces: ["**/src/surfaces/rest.ts"] }), "apps/desk/src/surfaces/extra/routes.ts")).toEqual(["unread_surface"]);
    const verdict = checkUnauthenticatedRoutes({
      app: "desk",
      readme: README,
      surfaces: [{ file: FILE, registered: entry() }, { file: "apps/desk/src/surfaces/hooks.ts" }, { file: "apps/desk/src/surfaces/admin.ts", registered: "off" }],
    });
    expect(verdict.findings.map((finding) => finding.kind)).toEqual(["unread_surface"]);
    expect(verdict.report).toContain("apps/desk/src/surfaces/hooks.ts, apps/desk/src/surfaces/admin.ts");
    expect(verdict.report).not.toContain(FILE);
    expectCites(verdict.report, "unread", ["SEC-01a"]);
  });

  it("passes one adapter named as a mount by its own path, and fails a mount that names more", () => {
    const ui = "apps/desk/src/surfaces/ui.ts";
    const mount = (files: string): unknown[] => entry({ mounts: [{ files, reason: "The UI adapter." }] });
    expect(kinds(README, mount(ui), ui)).toEqual([]);
    expect(kinds(README, mount(ui))).toEqual([]);
    // A glob names no one file a reviewer reads, and the files it covers stay owed to the rule.
    expect(kinds(README, mount("apps/desk/src/surfaces/**"))).toEqual(["wide_mount"]);
    expect(kinds(README, ["off", { mounts: [{ files: "apps/desk/src/surfaces/*.ts", reason: "All of it." }] }])).toEqual(["unread_surface", "wide_mount"]);
    expect(HAND_MOUNT_RULE).toBe("actionspace/no-hand-mounted-surface");
  });
});
