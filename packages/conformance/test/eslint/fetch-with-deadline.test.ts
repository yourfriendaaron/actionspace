/**
 * `fetch-with-deadline` (`ARCH-21b`): a bare `fetch` in an app's `src/`, the
 * kernel and connectors included, is refused, and so is `AbortSignal.timeout`;
 * `fetchWithDeadline` passes, as do tests, packages and an allow entry naming
 * the bound. A package `paths` names is held the same, its tests still outside. In browser code
 * (`DSN-20`) a bare `fetch` is refused outside the live client and the poll, whatever `paths`
 * names. A function the file defines under the name `fetch` is no HTTP client.
 * The library's connector example passes where an adopter puts it, and the
 * design system's app runtime (`src/app/`: the session gate and the API
 * client, which hands the page's `fetch` over and calls it only under a
 * deadline) passes where it ships.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import fetchWithDeadline from "../../src/eslint/rules/fetch-with-deadline.js";
import { capabilityFile, surfaceFile, tester, uiFile } from "./tester.js";

const connectorFile = "/repo/apps/crm/src/connectors/calendar/acme-calendar.ts";
const kernelFile = "/repo/apps/kernel/src/capabilities/exchange.ts";
const serverFile = "/repo/apps/crm/src/server.ts";
const appTest = "/repo/apps/crm/test/capabilities/firm.test.ts";
const libraryFile = "/repo/packages/capability/src/audit-client.ts";
const appConfig = "/repo/apps/crm/vite.config.ts";
const kernelPackageFile = "/repo/packages/kernel/src/surfaces/protocol-authorize.ts";
const kernelPackageTest = "/repo/packages/kernel/test/credential.test.ts";
const kernelPaths = { paths: ["packages/kernel/src/**"], allow: [] };
const everyPackage = { paths: ["**/packages/*/src/**"], allow: [] };

const calendarExample = readFileSync(
  fileURLToPath(new URL("../../../capability/src/examples/calendar-connector/acme-calendar.ts", import.meta.url)),
  "utf8",
);
const appRuntime = (file: string): { code: string; filename: string } => ({
  code: readFileSync(fileURLToPath(new URL(`../../../design-system/src/app/${file}`, import.meta.url)), "utf8"),
  filename: `/repo/packages/design-system/src/app/${file}`,
});
const sdkBound = { file: "**/src/connectors/mail/**", call: "fetch", reason: "The vendor SDK sets a 10 s request timeout on this client." };

tester.run("fetch-with-deadline", fetchWithDeadline, {
  valid: [
    {
      code: 'import { fetchWithDeadline } from "@yourfriendaaron/capability"; await fetchWithDeadline(url, { deadlineMs: 5_000, target: "kernel_token", logger });',
      filename: kernelFile,
    },
    { code: 'await fetchWithDeadline(endpoint, { method: "POST", deadlineMs: 5_000, target: "acme_token", fetch: deps.fetch });', filename: connectorFile },
    { code: calendarExample, filename: connectorFile },
    appRuntime("session-gate.ts"),
    appRuntime("api.ts"),
    // Wiring hands fetch over; it does not call it.
    { code: "export const calendar = createAcmeCalendarConnector({ fetch, logger, now });", filename: serverFile },
    // Outside a connectors directory a `fetch` member is as often a repository method.
    { code: "const firm = await firms.fetch(id);", filename: capabilityFile },
    { code: "await fetch(url);", filename: appTest },
    // The live client and the poll are the browser's read path (`DSN-20`).
    { code: "await fetch(url, { signal });", filename: "/repo/packages/design-system/src/live/client.ts" },
    { code: "await fetch(url, { signal });", filename: "/repo/packages/design-system/src/poll.ts" },
    { code: "await fetch('/api/firms');", filename: "/repo/apps/crm/ui/test/firm-table.test.tsx" },
    { code: "await fetch(url);", filename: libraryFile },
    { code: "await fetch(url);", filename: appConfig },
    { code: "await deps.fetch(url);", filename: "/repo/apps/crm/src/connectors/mail/client.ts", options: [{ allow: [sdkBound] }] },
    // A package is outside the rule until `paths` names it, and a test of a named package stays outside.
    { code: "await fetch(url, { signal: AbortSignal.timeout(5_000) });", filename: kernelPackageFile },
    { code: "await fetch(url, { signal: AbortSignal.timeout(5_000) });", filename: kernelPackageTest, options: [kernelPaths] },
    { code: "const signal = AbortSignal.timeout(2_000);", filename: "/repo/apps/crm/ui/firm-table.tsx" },
    // The live client stays the browser's read path when `paths` names every package's source.
    {
      code: "const client = createLiveClient({ fetch: fetch ?? ((input, init) => globalThis.fetch(input, init)) });",
      filename: "/repo/packages/design-system/src/live/provider.tsx",
      options: [everyPackage],
    },
    // A function the file defines under the name is no HTTP client.
    {
      code: "const fetch = (name) => cache.read(name); const answer = await fetch('billing.send');",
      filename: libraryFile,
      options: [everyPackage],
    },
    { code: "function fetch(name) { return store.get(name); } fetch('a');", filename: serverFile },
    {
      code: "const signal = AbortSignal.timeout(2_000);",
      filename: serverFile,
      options: [{ allow: [{ file: "**/src/server.ts", call: "AbortSignal.timeout", reason: "The probe's own 2 s bound; it fetches nothing." }] }],
    },
  ],
  invalid: [
    { code: "await fetch('/api/firms');", filename: uiFile, errors: [{ messageId: "uiFetch", data: { call: "fetch" } }] },
    { code: "await window.fetch(url);", filename: "/repo/packages/design-system/src/dashboard.tsx", errors: [{ messageId: "uiFetch", data: { call: "window.fetch" } }] },
    // In browser code a `fetch` member is no injected client.
    { code: "await deps.fetch(url); await fetch(url);", filename: "/repo/apps/crm/ui/connectors/client.ts", errors: [{ messageId: "uiFetch", data: { call: "fetch" } }] },
    { code: "await fetch(url);", filename: surfaceFile, errors: [{ messageId: "bareFetch", data: { call: "fetch" } }] },
    { code: "const answer = await fetch('https://login.example.com/token', init);", filename: kernelFile, errors: [{ messageId: "bareFetch" }] },
    { code: "await globalThis.fetch(url); await window.fetch(url); await self.fetch(url);", filename: serverFile, errors: Array.from({ length: 3 }, () => ({ messageId: "bareFetch" as const })) },
    { code: "await deps.fetch(deps.config.tokenEndpoint, { method: 'POST' });", filename: connectorFile, errors: [{ messageId: "bareFetch", data: { call: "deps.fetch" } }] },
    { code: "await fetch(url);", filename: "/repo/apps/crm/src/jobs/sync/sync-calendar.ts", errors: [{ messageId: "bareFetch" }] },
    {
      code: "await fetchImpl(url, { signal: AbortSignal.timeout(3_500) });",
      filename: serverFile,
      errors: [{ messageId: "platformTimeout" }],
    },
    {
      code: "const deadline = globalThis.AbortSignal.timeout(options.timeoutMs);",
      filename: kernelFile,
      errors: [{ messageId: "platformTimeout" }],
    },
    // `paths` brings the kernel package's source in: a bare fetch and the platform timeout are both refused.
    {
      code: "const response = await fetch(provider.tokenEndpoint, { method: 'POST', signal: AbortSignal.timeout(15_000) });",
      filename: kernelPackageFile,
      options: [kernelPaths],
      errors: [{ messageId: "bareFetch", data: { call: "fetch" } }, { messageId: "platformTimeout" }],
    },
    // Under `paths`, browser code outside the live client is still refused as browser code.
    {
      code: "await globalThis.fetch(url);",
      filename: "/repo/packages/design-system/src/dashboard.tsx",
      options: [everyPackage],
      errors: [{ messageId: "uiFetch", data: { call: "globalThis.fetch" } }],
    },
    // A binding to an injected client, or a parameter, may be one: it is still refused.
    {
      code: "const fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init)); await fetch(url, { method: 'POST' });",
      filename: libraryFile,
      options: [everyPackage],
      errors: [{ messageId: "bareFetch", data: { call: "globalThis.fetch" } }, { messageId: "bareFetch", data: { call: "fetch" } }],
    },
    {
      code: "export async function probe(fetch, url) { return fetch(url); }",
      filename: libraryFile,
      options: [everyPackage],
      errors: [{ messageId: "bareFetch", data: { call: "fetch" } }],
    },
    {
      code: "const signal = AbortSignal.timeout(TOKEN_ATTEMPT_TIMEOUT_MS);",
      filename: "/repo/packages/kernel/src/adapters/azure-managed-identity/credential.ts",
      options: [kernelPaths],
      errors: [{ messageId: "platformTimeout" }],
    },
    {
      code: "await fetch(url);",
      filename: connectorFile,
      options: [{ allow: [{ file: "**/src/connectors/**", call: "fetch", reason: "" }] }],
      errors: [{ messageId: "faultyAllow" }, { messageId: "bareFetch" }],
    },
    {
      code: "await fetch(url);",
      filename: connectorFile,
      options: [{ allow: [{ file: "**", call: "fetch", reason: "Everything is bounded." }] }],
      errors: [{ messageId: "faultyAllow" }, { messageId: "bareFetch" }],
    },
  ],
});
