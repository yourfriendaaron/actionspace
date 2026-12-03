/**
 * The layout model every path-scoped lint rule reads: one table over every
 * layer and every test-file variant, the shared layout setting, and the
 * per-rule path options `eslint.config.js` sets as escape hatches.
 *
 * The last block resolves the repository's own configuration, which imports
 * the pack from `dist/`; `pnpm test` builds first, bare `vitest` does not.
 */

import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";
import { describe, expect, it } from "vitest";
import { type Classified, classify } from "../../src/eslint/layout.js";
import noFrameworkImportBelowSurfaces from "../../src/eslint/rules/no-framework-import-below-surfaces.js";
import { tester } from "./tester.js";

const REPO = fileURLToPath(new URL("../../../../", import.meta.url));

const none: Classified = { app: undefined, layer: undefined, domain: undefined, kernel: false, isTest: false };
const crm = (more: Partial<Classified>): Classified => ({ ...none, app: "crm", ...more });

describe("classify", () => {
  it.each<[string, Classified]>([
    // Every layer, inside an app.
    ["/repo/apps/crm/src/surfaces/rest.ts", crm({ layer: "surface" })],
    ["/repo/apps/crm/src/capabilities/firm/create.ts", crm({ layer: "capability", domain: "firm" })],
    ["/repo/apps/crm/src/domain/firm/model.ts", crm({ layer: "domain", domain: "firm" })],
    ["/repo/apps/crm/src/connectors/stripe/client.ts", crm({ layer: "connector", domain: "stripe" })],
    ["/repo/apps/crm/src/jobs/billing/drain.ts", crm({ layer: "job", domain: "billing" })],
    ["/repo/apps/crm/src/db/firm/schema.ts", crm({ layer: "db", domain: "firm" })],
    ["/repo/apps/crm/ui/firm-table.tsx", crm({ layer: "ui" })],
    ["/repo/apps/kernel/src/surfaces/rest.ts", { ...none, app: "kernel", layer: "surface", kernel: true }],
    ["/repo/apps/kernel/src/identity/session.ts", { ...none, app: "kernel", kernel: true }],
    // A file directly under a layer names no domain.
    ["/repo/apps/crm/src/domain/index.ts", crm({ layer: "domain" })],
    // Outside a layer, outside an app, and a package's own layers.
    ["/repo/apps/crm/src/server.ts", crm({})],
    ["/repo/apps/crm.ts", none],
    ["/repo/packages/capability/src/surfaces/rest.ts", { ...none, layer: "surface" }],
    ["/repo/scripts/check.ts", none],
    // Test files, anywhere.
    ["/repo/apps/crm/src/surfaces/rest.test.ts", crm({ layer: "surface", isTest: true })],
    ["/repo/apps/crm/src/domain/firm/model.spec.ts", crm({ layer: "domain", domain: "firm", isTest: true })],
    ["/repo/packages/capability/src/pipeline.test.ts", { ...none, isTest: true }],
    // Test directories outside `src/`.
    ["/repo/apps/crm/test/rest.ts", crm({ isTest: true })],
    ["/repo/apps/crm/tests/rest.ts", crm({ isTest: true })],
    ["/repo/apps/crm/__tests__/rest.ts", crm({ isTest: true })],
    ["/repo/apps/crm/__mocks__/auth.ts", crm({ isTest: true })],
    ["/repo/apps/crm/e2e/routes.ts", crm({ isTest: true })],
    ["/repo/apps/crm/ui/test/firm-table.tsx", crm({ layer: "ui", isTest: true })],
    ["/repo/packages/capability/test/helpers.ts", { ...none, isTest: true }],
    ["/repo/test/live/env.ts", { ...none, isTest: true }],
    // The harness names count outside `src/` only.
    ["/repo/apps/crm/vitest.setup.ts", crm({ isTest: true })],
    ["/repo/apps/crm/src/server.setup.ts", crm({})],
    ["/repo/apps/crm/src/e2e/routes.ts", crm({})],
    // Inside `src/`, a test directory counts unless it is a domain's name.
    ["/repo/apps/crm/src/surfaces/__tests__/rest.ts", crm({ layer: "surface", isTest: true })],
    ["/repo/apps/crm/src/__mocks__/auth.ts", crm({ isTest: true })],
    ["/repo/apps/crm/src/capabilities/tests/create.ts", crm({ layer: "capability", domain: "tests" })],
    ["/repo/apps/crm/src/domain/test/model.ts", crm({ layer: "domain", domain: "test" })],
    ["/repo/apps/crm/src/domain/firm/test/model.ts", crm({ layer: "domain", domain: "firm", isTest: true })],
    // An app named for a layer keeps its own layers.
    ["/repo/apps/ui/src/surfaces/rest.ts", { ...none, app: "ui", layer: "surface" }],
    ["/repo/apps/ui/ui/page.tsx", { ...none, app: "ui", layer: "ui" }],
    // Windows separators read the same.
    ["C:\\repo\\apps\\crm\\src\\surfaces\\rest.ts", crm({ layer: "surface" })],
  ])("%s", (filename, expected) => {
    expect(classify(filename)).toEqual(expected);
  });

  it("never reads a directory above the repository as a test tree", () => {
    expect(classify("/home/me/test/repo/scripts/check.ts").isTest).toBe(true);
    expect(classify("/home/me/test/repo/scripts/check.ts", { cwd: "/home/me/test/repo" }).isTest).toBe(false);
  });

  it("reads the app from the whole path when ESLint runs from inside the app", () => {
    expect(classify("/repo/apps/crm/src/surfaces/rest.ts", { cwd: "/repo/apps/crm" })).toEqual(crm({ layer: "surface" }));
    expect(classify("/repo/apps/crm/test/rest.ts", { cwd: "/repo/apps/crm" }).isTest).toBe(true);
    expect(classify("/srv/apps/crm/scripts/check.ts", { cwd: "/srv/apps/crm/scripts" }).app).toBe("crm");
  });

  it("reads a trailing slash as a directory, so an import of an app's root names the app", () => {
    expect(classify("/repo/apps/billing/").app).toBe("billing");
    expect(classify("/repo/apps/billing").app).toBeUndefined();
    expect(classify("/repo/apps/crm/src/domain/firm/").domain).toBe("firm");
  });

  it("moves every answer with the layout", () => {
    const layout = { apps: "services", kernel: "gate", layers: { surface: "src/edge" }, testDirectories: ["spec"] };
    expect(classify("/repo/services/gate/src/edge/rest.ts", { layout })).toEqual({
      ...none,
      app: "gate",
      layer: "surface",
      kernel: true,
    });
    expect(classify("/repo/services/crm/spec/rest.ts", { layout }).isTest).toBe(true);
    expect(classify("/repo/services/crm/test/rest.ts", { layout }).isTest).toBe(false);
    expect(classify("/repo/apps/crm/src/surfaces/rest.ts", { layout })).toEqual(none);
  });
});

tester.run("the layout setting and a rule's own path option", noFrameworkImportBelowSurfaces, {
  valid: [
    { code: 'import { Hono } from "hono";', filename: "/repo/apps/crm/src/surfaces/rest.ts" },
    {
      // The shared setting moves the surface layer for every rule.
      code: 'import { Hono } from "hono";',
      filename: "/repo/apps/crm/src/edge/rest.ts",
      settings: { actionspace: { layout: { layers: { surface: "src/edge" } } } },
    },
    {
      // A rule's own option replaces the layout for that rule alone.
      code: 'import { Hono } from "hono";',
      filename: "/repo/apps/crm/src/http/rest.ts",
      options: [{ surfaces: ["**/src/http/**"], frameworks: ["hono"] }],
    },
  ],
  invalid: [
    {
      code: 'import { Hono } from "hono";',
      filename: "/repo/apps/crm/src/surfaces/rest.ts",
      settings: { actionspace: { layout: { layers: { surface: "src/edge" } } } },
      errors: [{ messageId: "frameworkBelowSurface" }],
    },
    {
      code: 'import { Hono } from "hono";',
      filename: "/repo/apps/crm/src/surfaces/rest.ts",
      options: [{ surfaces: ["**/src/http/**"], frameworks: ["hono"] }],
      errors: [{ messageId: "frameworkBelowSurface" }],
    },
  ],
});

describe("the path options in eslint.config.js", () => {
  const eslint = new ESLint({ cwd: REPO });
  const findings = async (filePath: string, code: string, rule: string): Promise<number> => {
    const [result] = await eslint.lintText(code, { filePath: `${REPO}${filePath}` });
    return result?.messages.filter((message) => message.ruleId === `actionspace/${rule}`).length ?? -1;
  };

  it("still widen the surfaces for a test that drives real routes and for a worked example's surfaces", async () => {
    const framework = 'import { Hono } from "hono";\nexport const app: Hono = new Hono();\n';
    expect(await findings("packages/capability/test/drives-routes.test.ts", framework, "no-framework-import-below-surfaces")).toBe(0);
    expect(await findings("packages/capability/src/examples/crm/surfaces/rest.ts", framework, "no-framework-import-below-surfaces")).toBe(0);
    expect(await findings("packages/capability/src/pipeline-probe.ts", framework, "no-framework-import-below-surfaces")).toBe(1);
  });

  it("still name the live tier's config accessor", async () => {
    const read = "export const url: string | undefined = process.env.DATABASE_URL;\n";
    expect(await findings("test/live/env.ts", read, "no-raw-env")).toBe(0);
    expect(await findings("test/live/probe.ts", read, "no-raw-env")).toBe(1);
  });
}, 60_000);
