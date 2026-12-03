/**
 * Shared RuleTester wiring. Vitest runs with `globals: false`, so RuleTester's
 * hooks have to be handed to it explicitly.
 */

import { RuleTester } from "@typescript-eslint/rule-tester";
import * as vitest from "vitest";

RuleTester.afterAll = vitest.afterAll;
RuleTester.it = vitest.it;
RuleTester.itOnly = vitest.it.only;
RuleTester.describe = vitest.describe;

/** No type information: every rule in this pack matches on shape. */
export const tester = new RuleTester();

export const jsxTester = new RuleTester({
  languageOptions: { parserOptions: { ecmaFeatures: { jsx: true } } },
});

/** Paths inside an app, for the path-scoped rules. */
export const surfaceFile = "/repo/apps/crm/src/surfaces/rest.ts";
export const capabilityFile = "/repo/apps/crm/src/capabilities/firm.ts";
export const domainFile = "/repo/apps/crm/src/domain/firm.ts";
export const uiFile = "/repo/apps/crm/ui/firm-table.tsx";
