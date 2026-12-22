/**
 * `job-carries-correlation` (`IDN-07`), `connector-failure-logged`
 * (`OBS-05`, `CONN-07`), `no-job-db-access` (`ARCH-23`) and
 * `no-connector-in-kernel` (`CONN-01`).
 */

import tsParser from "@typescript-eslint/parser";
import { type ESLint, Linter } from "eslint";
import { describe, expect, it } from "vitest";
import plugin from "../../src/eslint/index.js";
import { matchesFile } from "../../src/eslint/layout.js";
import connectorFailureLogged, { deadlineFailureLogged } from "../../src/eslint/rules/connector-failure-logged.js";
import jobCarriesCorrelation from "../../src/eslint/rules/job-carries-correlation.js";
import noConnectorInKernel from "../../src/eslint/rules/no-connector-in-kernel.js";
import noJobDbAccess from "../../src/eslint/rules/no-job-db-access.js";
import { capabilityFile, tester } from "./tester.js";

const connectorFile = "/repo/apps/crm/src/connectors/calendar/client.ts";
const jobFile = "/repo/apps/crm/src/jobs/sync-calendar.ts";
const kernelFile = "/repo/apps/kernel/src/capabilities/grant.ts";

tester.run("job-carries-correlation", jobCarriesCorrelation, {
  valid: [
    { code: "runJob({ capability: 'sync', correlation_id: row.correlation_id }, deps);", filename: capabilityFile },
    { code: "runJob({ capability: 'sync', correlation_id: newId() }, deps);", filename: capabilityFile },
    // A spread may carry it; the rule cannot see through.
    { code: "runJob({ ...row }, deps);", filename: capabilityFile },
    // Not an object literal: out of reach.
    { code: "runJob(args, deps);", filename: capabilityFile },
    { code: "enqueue({ capability: 'sync' });", filename: capabilityFile },
  ],
  invalid: [
    {
      code: "runJob({ capability: 'sync' }, deps);",
      filename: capabilityFile,
      errors: [{ messageId: "missingCorrelation" }],
    },
    {
      code: "jobs.runJob({ capability: 'sync', input: {} }, deps);",
      filename: capabilityFile,
      errors: [{ messageId: "missingCorrelation" }],
    },
    {
      code: "queue.run({ capability: 'sync' });",
      filename: capabilityFile,
      options: [{ callees: ["run"] }],
      errors: [{ messageId: "missingCorrelation" }],
    },
  ],
});

tester.run("connector-failure-logged-deadline", deadlineFailureLogged, {
  valid: [
    {
      code: `
        async function call() {
          const r = await fetchWithDeadline(url, { deadlineMs: 5000 });
          if (!r.ok) logger.internal('connector_call_failed', { provider: 'acme', operation: 'list' });
        }`,
      filename: connectorFile,
    },
    { code: "await fetchWithDeadline(url, {});", filename: capabilityFile },
    // `connector-failure-logged` reports this file; a finding is not reported twice.
    { code: "await fetchWithDeadline(url, {}); await fetch(url);", filename: connectorFile },
  ],
  invalid: [
    {
      code: "export async function send() { return await fetchWithDeadline(url, { deadlineMs: 5000 }); }",
      filename: connectorFile,
      errors: [{ messageId: "failureNotLogged" }],
    },
    {
      code: "await fetchWithDeadline(url, {}); logger.internal('connector_call_failed', { provider: 'acme' });",
      filename: connectorFile,
      errors: [{ messageId: "failureNotLogged" }],
    },
  ],
});

tester.run("connector-failure-logged", connectorFailureLogged, {
  valid: [
    {
      code: `
        async function call() {
          const r = await fetch(url);
          if (!r.ok) logger.internal('connector_call_failed', { provider: 'acme', operation: 'list' });
        }`,
      filename: connectorFile,
    },
    // Outside a connectors directory.
    { code: "await fetch(url);", filename: capabilityFile },
    // No provider call.
    { code: "export const x = 1;", filename: connectorFile },
    {
      code: "deps.fetch(url); log.internal('connector_call_failed', { provider: 'p', operation: 'o' });",
      filename: "/repo/packages/capability/src/examples/calendar-connector/acme.ts",
    },
  ],
  invalid: [
    {
      code: "async function call() { return await fetch(url); }",
      filename: connectorFile,
      errors: [{ messageId: "failureNotLogged" }],
    },
    {
      code: "async function call() { await deps.fetch(url); logger.internal('connector_call_failed', { provider: 'p' }); }",
      filename: connectorFile,
      errors: [{ messageId: "failureNotLogged" }],
    },
    {
      code: "async function call() { await deps.fetch(url); }",
      filename: "/repo/packages/capability/src/examples/calendar-connector/acme.ts",
      errors: [{ messageId: "failureNotLogged" }],
    },
  ],
});

tester.run("no-job-db-access", noJobDbAccess, {
  valid: [
    { code: 'import { invoke } from "../capabilities/invoker.js";', filename: jobFile },
    // A type carries no handle.
    { code: 'import type { Pool } from "pg";', filename: jobFile },
    // The same import is the point one directory over.
    { code: 'import { db } from "../db/client.js";', filename: capabilityFile },
    // A neighbouring module whose name only ends the same way.
    { code: 'import { render } from "../repository-view.js";', filename: jobFile },
    // What a job takes from the database runtime without a handle.
    { code: 'import { createLogger, runMain } from "@yourfriendaaron/runtime-pg";', filename: jobFile },
    { code: 'import type { pgHandleOf } from "@yourfriendaaron/runtime-pg";', filename: jobFile },
    // A domain called jobs is not the job layer, and neither is its live test.
    { code: 'import { jobs } from "../../db/schema.js";', filename: "/repo/apps/crm/src/capabilities/jobs/post-job.ts" },
    { code: 'import { eq } from "drizzle-orm";', filename: "/repo/apps/crm/src/db/jobs/queries.ts" },
    { code: 'import { Pool } from "pg";', filename: "/repo/apps/crm/test/jobs/post-job.live.test.ts" },
  ],
  invalid: [
    {
      code: 'import { Pool } from "pg";',
      filename: jobFile,
      errors: [{ messageId: "dbInJob", data: { source: "pg" } }],
    },
    {
      code: 'import { events } from "../db/schema.js";',
      filename: jobFile,
      errors: [{ messageId: "dbInJob" }],
    },
    {
      code: 'const { firms } = await import("../firm-repository.js");',
      filename: jobFile,
      errors: [{ messageId: "dbInJob" }],
    },
    {
      code: 'import { createPgDomainHandles, pgHandleOf, runMain } from "@yourfriendaaron/runtime-pg";',
      filename: "/repo/apps/crm/src/jobs/sweep.ts",
      errors: [{ messageId: "handleInJob", data: { source: "@yourfriendaaron/runtime-pg", names: "createPgDomainHandles, pgHandleOf" } }],
    },
    {
      code: 'import * as runtime from "@yourfriendaaron/runtime-pg";',
      filename: jobFile,
      errors: [{ messageId: "handleInJob" }],
    },
    {
      code: 'import { store } from "../store.js";',
      filename: "/repo/apps/crm/src/schedules/nightly.ts",
      options: [{ jobs: ["**/schedules/**"], deny: ["**/store"], handles: {} }],
      errors: [{ messageId: "dbInJob" }],
    },
  ],
});

tester.run("no-connector-in-kernel", noConnectorInKernel, {
  valid: [
    { code: 'import { define } from "@yourfriendaaron/capability";', filename: kernelFile },
    // A connector belongs to the app whose domain owns the vendor's tokens.
    { code: "export const provider = 'acme';", filename: connectorFile },
    { code: 'import { listEvents } from "../connectors/calendar/client.js";', filename: capabilityFile },
    // A neighbouring module whose name only starts the same way.
    { code: 'import { pool } from "../connectors-pool.js";', filename: kernelFile },
  ],
  invalid: [
    {
      code: "export const provider = 'acme';",
      filename: "/repo/apps/kernel/src/connectors/directory/acme.ts",
      errors: [{ messageId: "connectorInKernel" }],
    },
    {
      code: 'import { getDelegatedToken } from "../connectors/directory/acme.js";',
      filename: kernelFile,
      errors: [{ messageId: "connectorImported", data: { source: "../connectors/directory/acme.js" } }],
    },
    {
      code: 'import { listEvents } from "@crm/connectors/calendar";',
      filename: kernelFile,
      errors: [{ messageId: "connectorImported" }],
    },
    {
      code: 'import { client } from "../vendors/acme.js";',
      filename: "/repo/apps/identity/src/capabilities/grant.ts",
      options: [{ kernel: ["**/apps/identity/**"], connectors: ["**/vendors/**"] }],
      errors: [{ messageId: "connectorImported" }],
    },
  ],
});

/** Rule ids a file gets, linted by the pack with `cwd` as the repository, as an eslint run from there sees it. */
const firing = (rule: string, code: string, filename: string, cwd: string): string[] =>
  new Linter({ cwd })
    .verify(
      code,
      {
        files: ["**/*.ts"],
        languageOptions: { parser: tsParser },
        plugins: { actionspace: plugin as unknown as ESLint.Plugin },
        rules: { [`actionspace/${rule}`]: "error" },
      },
      { filename },
    )
    .map((message) => message.ruleId ?? message.message);

// A rule's path glob reads the file below the repository: a checkout under a
// directory the glob names (`.worktrees/sign-connector`) is not inside it.
describe("a rule's path glob ignores the directories above the repository", () => {
  const checkout = "/home/me/repo/.worktrees/x-connector";
  const unlogged = "async function call() { return await fetch(url); }";

  it("connector-failure-logged does not fire on every file of a checkout named *-connector", () => {
    expect(firing("connector-failure-logged", unlogged, `${checkout}/apps/crm/src/app.ts`, checkout)).toEqual([]);
    expect(firing("connector-failure-logged", unlogged, `${checkout}/src/app.ts`, checkout)).toEqual([]);
  });

  it("connector-failure-logged still fires below the repository's src/connectors/ and *-connector/ directories", () => {
    expect(firing("connector-failure-logged", unlogged, `${checkout}/apps/crm/src/connectors/acme.ts`, checkout)).toEqual([
      "actionspace/connector-failure-logged",
    ]);
    expect(firing("connector-failure-logged", unlogged, `${checkout}/packages/pkg-connector/acme.ts`, checkout)).toEqual([
      "actionspace/connector-failure-logged",
    ]);
  });

  it("connector-failure-logged reads a run from inside a package below the repository, not below the package", () => {
    const pkg = `${checkout}/packages/pkg-connector`;
    expect(firing("connector-failure-logged", unlogged, `${pkg}/src/acme.ts`, pkg)).toEqual(["actionspace/connector-failure-logged"]);
    const app = `${checkout}/apps/crm`;
    expect(firing("connector-failure-logged", unlogged, `${app}/src/app.ts`, app)).toEqual([]);
  });

  it("connector-failure-logged reads a checkout that itself sits in a packages/ or apps/ directory below the checkout", () => {
    const nested = "/home/me/packages/x-connector";
    expect(firing("connector-failure-logged", unlogged, `${nested}/apps/crm/src/app.ts`, nested)).toEqual([]);
    expect(firing("connector-failure-logged", unlogged, `${nested}/packages/pkg-connector/acme.ts`, nested)).toEqual([
      "actionspace/connector-failure-logged",
    ]);
    const deep = "/srv/apps/prod-connector/repo";
    expect(firing("connector-failure-logged", unlogged, `${deep}/apps/crm/src/app.ts`, deep)).toEqual([]);
  });

  // eslint lints no file outside its working directory, but a rule may resolve an import there.
  it("a path outside the working directory is matched whole", () => {
    expect(matchesFile({ filename: `${checkout}/src/a.ts`, cwd: checkout }, ["**/*-connector/**"], "/elsewhere/pkg-connector/acme.ts")).toBe(true);
    expect(matchesFile({ filename: `${checkout}/src/a.ts`, cwd: checkout }, ["**/*-connector/**"])).toBe(false);
  });

  // A second rule's `**/connectors/**` default, on the file and on an import's resolved target.
  it("no-connector-in-kernel does not take a kernel file or its import for a connector under a directory named connectors above the repository", () => {
    const repo = "/srv/connectors/repo";
    const kernel = `${repo}/apps/kernel/src/capabilities/grant.ts`;
    expect(firing("no-connector-in-kernel", 'import { pool } from "./grant-helpers.js";', kernel, repo)).toEqual([]);
    expect(firing("no-connector-in-kernel", 'import { token } from "../connectors/acme.js";', kernel, repo)).toEqual([
      "actionspace/no-connector-in-kernel",
    ]);
  });
});
