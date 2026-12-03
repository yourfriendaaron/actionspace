/**
 * The observability rules (`contracts/observability.md`): `no-raw-console`
 * (`OBS-01`) and `require-log-in-fallback-catch` (`OBS-06`).
 */

import noRawConsole from "../../src/eslint/rules/no-raw-console.js";
import requireLogInFallbackCatch from "../../src/eslint/rules/require-log-in-fallback-catch.js";
import { capabilityFile, domainFile, surfaceFile, tester } from "./tester.js";

const connectorFile = "/repo/apps/crm/src/connectors/calendar/client.ts";
const cliFile = "/repo/apps/crm/src/cli.ts";

tester.run("no-raw-console", noRawConsole, {
  valid: [
    { code: "logger.internal('job_started', { job: 'sync' });", filename: capabilityFile },
    // A CLI entry's declared report output.
    { code: "process.stdout.write(JSON.stringify(out));", filename: cliFile },
    { code: "console.log(listing);", filename: "/repo/apps/crm/src/cli/report.ts" },
    // Outside `src/`: scripts and tests are not app code.
    { code: "console.log('wrote snapshot');", filename: "/repo/templates/registry-snapshot.mjs" },
    { code: "console.error(diff);", filename: "/repo/apps/crm/test/snapshot.test.ts" },
    // Some other stream's write is not stdout.
    { code: "socket.write(frame);", filename: surfaceFile },
  ],
  invalid: [
    {
      code: "console.log('signed in', sub);",
      filename: domainFile,
      errors: [{ messageId: "rawConsole", data: { method: "log" } }],
    },
    {
      code: "try { a(); } catch (err) { console.error(err); throw err; }",
      filename: surfaceFile,
      errors: [{ messageId: "rawConsole", data: { method: "error" } }],
    },
    {
      code: "process.stderr.write(`failed: ${String(err)}\\n`);",
      filename: connectorFile,
      errors: [{ messageId: "rawStream", data: { stream: "stderr" } }],
    },
    {
      code: "process.stdout.write(line);",
      filename: capabilityFile,
      errors: [{ messageId: "rawStream", data: { stream: "stdout" } }],
    },
  ],
});

/** RuleTester types `options` against the full `Options`; these repeat the defaults. */
const FALLBACK_DEFAULTS = {
  paths: ["**/surfaces/**", "**/protocol/**", "**/identity/**", "**/connectors/**", "**/jobs/**"],
  loggers: ["logger", "log"],
  refusals: [] as string[],
  decoders: ["JSON.parse", "decodeURIComponent", "decodeURI", "atob", "URL", "BigInt", "structuredClone"],
};

tester.run("require-log-in-fallback-catch", requireLogInFallbackCatch, {
  valid: [
    // Rethrows.
    { code: "try { return await a(); } catch (err) { throw new BadGateway(err); }", filename: connectorFile },
    // Logs a catalogued event, then answers.
    {
      code: "try { return await exchange(code); } catch (err) { deps.logger.internal('auth_failed', { reason: 'code_exchange_failed' }); return signedOut(); }",
      filename: "/repo/apps/kernel/src/identity/callback.ts",
    },
    // Hands the logger to the helper that renders the answer.
    {
      code: "try { return await run(); } catch (err) { return problemResponse(c, err, id, base, logger); }",
      filename: surfaceFile,
    },
    // No fallback: the catch neither returns nor swallows (`no-empty-catch` owns those).
    { code: "try { a(); } catch (err) { recordFailure(err); }", filename: surfaceFile },
    // A return inside a nested function is not this catch's answer.
    {
      code: "try { a(); } catch (err) { queue.push(() => { return retry(); }); throw err; }",
      filename: surfaceFile,
    },
    // Outside the default paths.
    { code: "try { return parse(x); } catch { return undefined; }", filename: domainFile },
    // A configured path list replaces the default.
    {
      code: "try { return parse(x); } catch { return undefined; }",
      filename: surfaceFile,
      options: [{ paths: ["**/adapters/**"], loggers: ["logger"], refusals: [], decoders: [] }],
    },
    // A refusal helper the app names, because it logs the refusal it renders.
    {
      code: "try { return await exchange(code); } catch (err) { return refuse(c, 'invalid_grant', err); }",
      filename: "/repo/apps/kernel/src/protocol/token.ts",
      options: [{ ...FALLBACK_DEFAULTS, refusals: ["refuse", "logFailure"] }],
    },
    {
      code: "try { await grants.revoke(id); return ok(); } catch (err) { deps.logFailure(c, err); return failed(c); }",
      filename: surfaceFile,
      options: [{ ...FALLBACK_DEFAULTS, refusals: ["logFailure"] }],
    },
    // An expected answer: a bound-less catch around a decode that awaits nothing, returning a sentinel.
    { code: "function read(raw) { try { return JSON.parse(raw); } catch { return undefined; } }", filename: surfaceFile },
    { code: "function segment(s) { try { return decodeURIComponent(s); } catch { return null; } }", filename: "/repo/apps/crm/src/protocol/path.ts" },
    { code: "function href(s) { try { return new URL(s); } catch { return undefined; } }", filename: connectorFile },
    {
      code: "function body(raw) { try { return { kind: 'json', value: JSON.parse(raw.trim()) }; } catch { return { kind: 'malformed', raw }; } }",
      filename: surfaceFile,
    },
    {
      code: "function secret(text) { let value; try { value = JSON.parse(atob(text)); } catch { return MALFORMED; } return value; }",
      filename: "/repo/apps/kernel/src/identity/client-auth.ts",
    },
    // A decoder the app adds.
    {
      code: "function frame(b) { try { return base64url.decode(b); } catch { return null; } }",
      filename: "/repo/apps/crm/src/protocol/frame.ts",
      options: [{ ...FALLBACK_DEFAULTS, decoders: ["base64url.decode"] }],
    },
  ],
  invalid: [
    {
      // A refusal helper the option does not name is not a log.
      code: "try { return await exchange(code); } catch (err) { return refuse(c, 'invalid_grant'); }",
      filename: "/repo/apps/kernel/src/protocol/token.ts",
      errors: [{ messageId: "fallbackWithoutLog" }],
    },
    {
      // A catch that binds the error is not the expected-answer form.
      code: "function read(raw) { try { return JSON.parse(raw); } catch (err) { return undefined; } }",
      filename: surfaceFile,
      errors: [{ messageId: "fallbackWithoutLog" }],
    },
    {
      // A decode beside an await: the awaited call can fail for an operational reason.
      code: "async function read() { try { return JSON.parse(await provider.fetch()); } catch { return undefined; } }",
      filename: connectorFile,
      errors: [{ messageId: "fallbackWithoutLog" }],
    },
    {
      // No decode: a bound-less catch alone is not an expected answer.
      code: "function rows() { try { return provider.listSync(); } catch { return []; } }",
      filename: connectorFile,
      errors: [{ messageId: "fallbackWithoutLog" }],
    },
    {
      // A fallback that does work is not a sentinel.
      code: "function read(raw) { try { return JSON.parse(raw); } catch { return defaults(); } }",
      filename: surfaceFile,
      errors: [{ messageId: "fallbackWithoutLog" }],
    },
    {
      // Work before the return is not a sentinel answer either.
      code: "function read(raw) { try { return JSON.parse(raw); } catch { cache.clear(); return undefined; } }",
      filename: surfaceFile,
      errors: [{ messageId: "fallbackWithoutLog" }],
    },
    {
      code: "try { return await exchange(code); } catch { return { signedIn: false }; }",
      filename: "/repo/apps/kernel/src/identity/callback.ts",
      errors: [{ messageId: "fallbackWithoutLog" }],
    },
    {
      code: "async function rows() { try { return await provider.list(); } catch (err) { return []; } }",
      filename: connectorFile,
      errors: [{ messageId: "fallbackWithoutLog" }],
    },
    {
      // A return in a branch is still the catch's answer.
      code: "try { a(); } catch (err) { if (isTimeout(err)) return null; return fallback; }",
      filename: "/repo/apps/crm/src/jobs/sync.ts",
      errors: [{ messageId: "fallbackWithoutLog" }],
    },
    {
      // A raw console call is not a catalogued event.
      code: "try { return parse(x); } catch (err) { console.warn(err); return undefined; }",
      filename: "/repo/apps/crm/src/protocol/frame.ts",
      errors: [{ messageId: "fallbackWithoutLog" }],
    },
  ],
});
