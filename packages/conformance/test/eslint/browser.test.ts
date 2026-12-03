/**
 * The browser-code rules (`DSN-15`, `DSN-19`, `DSN-20`, `DSN-22`, `DSN-24`,
 * `DSN-26`, `DSN-27`): each reads an app's `ui/` and the design system's
 * `src/`, tests aside, and exempts the design-system module that is its
 * sanctioned path. `no-playwright-sleep` reads Playwright specs instead,
 * and `no-fixed-wait-in-test`, which shares its sleep, every test file.
 */

import noConstructedContextValue from "../../src/eslint/rules/no-constructed-context-value.js";
import noEffectFetch from "../../src/eslint/rules/no-effect-fetch.js";
import noFixedWaitInTest from "../../src/eslint/rules/no-fixed-wait-in-test.js";
import noPlaywrightSleep from "../../src/eslint/rules/no-playwright-sleep.js";
import noRafFocus from "../../src/eslint/rules/no-raf-focus.js";
import noRawProblemDetail from "../../src/eslint/rules/no-raw-problem-detail.js";
import noUntrustedNoteRender from "../../src/eslint/rules/no-untrusted-note-render.js";
import noZonelessTimeFormat from "../../src/eslint/rules/no-zoneless-time-format.js";
import { capabilityFile, jsxTester, uiFile } from "./tester.js";

const designSystem = (file: string): string => `/repo/packages/design-system/src/${file}`;
const uiTest = "/repo/apps/crm/ui/test/firm-table.test.tsx";

jsxTester.run("no-effect-fetch", noEffectFetch, {
  valid: [
    { code: "const firms = useQuery({ queryKey: ['firm'], queryFn: ({ signal }) => live.read('/api/firms', { signal }) });", filename: uiFile },
    // A read on an event, outside any effect, is the caller's to bound (fetch-with-deadline holds it).
    { code: "const onClick = () => fetch('/api/firms');", filename: uiFile },
    { code: "useEffect(() => { document.title = 'Firms'; }, []);", filename: uiFile },
    // The live client and the poll are the read path.
    { code: "useEffect(() => { fetch(url, { signal }); }, []);", filename: designSystem("live/provider.tsx") },
    { code: "useEffect(() => { fetch(url); }, []);", filename: designSystem("poll.ts") },
    { code: "useEffect(() => { fetch(url); }, []);", filename: uiTest },
    { code: "useEffect(() => { fetch(url); }, []);", filename: capabilityFile },
  ],
  invalid: [
    { code: "useEffect(() => { fetch('/api/firms').then(setFirms); }, []);", filename: uiFile, errors: [{ messageId: "effectFetch", data: { call: "fetch" } }] },
    {
      code: "React.useLayoutEffect(() => { async function load() { const r = await window.fetch(url); } void load(); }, [url]);",
      filename: uiFile,
      errors: [{ messageId: "effectFetch", data: { call: "window.fetch" } }],
    },
    { code: "useEffect(function () { void fetchWithDeadline(url, options); }, []);", filename: designSystem("dashboard.tsx"), errors: [{ messageId: "effectFetch" }] },
    { code: "useEffect(() => { const xhr = new XMLHttpRequest(); }, []);", filename: uiFile, errors: [{ messageId: "effectFetch", data: { call: "new XMLHttpRequest" } }] },
  ],
});

jsxTester.run("no-zoneless-time-format", noZonelessTimeFormat, {
  valid: [
    { code: "const label = formatInZone(invoice.due_at, { dateStyle: 'medium' });", filename: uiFile },
    { code: "const label = new Date(at).toLocaleString('en-CA', { timeZone: zone });", filename: uiFile },
    { code: "const label = new Intl.DateTimeFormat('en-CA', { timeStyle: 'short', timeZone }).format(at);", filename: uiFile },
    // A number's toLocaleString is no time.
    { code: "const total = count.toLocaleString();", filename: uiFile },
    // A name ending in "at" that is no camel-case `…At` is no time.
    { code: "const label = format.toLocaleString('en-CA');", filename: uiFile },
    { code: "const label = position.lat.toLocaleString('en-CA');", filename: uiFile },
    { code: "const label = stat.toLocaleString();", filename: uiFile },
    // A name ending in "date" that is no `…Date` is no time either.
    { code: "const label = update.toLocaleString();", filename: uiFile },
    { code: "const opts = { timeZone }; const label = createdAt.toLocaleString(undefined, opts);", filename: uiFile },
    // The zone module is the sanctioned formatter.
    { code: "const zone = Intl.DateTimeFormat().resolvedOptions().timeZone; const f = new Intl.DateTimeFormat(locale);", filename: designSystem("zone.tsx") },
    { code: "const label = new Date().toLocaleTimeString();", filename: uiTest },
  ],
  invalid: [
    { code: "const label = invoice.due_at.toLocaleDateString();", filename: uiFile, errors: [{ messageId: "zoneless", data: { call: "toLocaleDateString" } }] },
    { code: "const label = new Date(at).toLocaleString();", filename: uiFile, errors: [{ messageId: "zoneless", data: { call: "toLocaleString" } }] },
    { code: "const label = createdAt.toLocaleString('en-CA');", filename: designSystem("metric-chart.tsx"), errors: [{ messageId: "zoneless" }] },
    { code: "const label = value.toLocaleString('en-CA', { hour: 'numeric' });", filename: uiFile, errors: [{ messageId: "zoneless" }] },
    { code: "const label = startDate.toLocaleString();", filename: uiFile, errors: [{ messageId: "zoneless", data: { call: "toLocaleString" } }] },
    { code: "const f = new Intl.DateTimeFormat('en-CA', { dateStyle: 'long' }); const g = Intl.DateTimeFormat();", filename: uiFile, errors: [{ messageId: "zoneless" }, { messageId: "zoneless" }] },
    { code: "const label = start.toTimeString();", filename: uiFile, errors: [{ messageId: "zoneless", data: { call: "toTimeString" } }] },
    { code: "const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;", filename: uiFile, errors: [{ messageId: "browserZone" }, { messageId: "zoneless" }] },
  ],
});

jsxTester.run("no-raw-problem-detail", noRawProblemDetail, {
  valid: [
    { code: "const view = <ScreenState state={stateFor(problem)} onReread={reread} />;", filename: uiFile },
    // A CustomEvent's detail and a state's own sentence are no problem.
    { code: "const onPick = (event) => setPick(event.detail); const s = <p>{state.detail}</p>;", filename: uiFile },
    { code: "const p = <p>{problem.detail}</p>;", filename: designSystem("states.tsx") },
    { code: "const sentence = (problem) => SENTENCES[problem.code] ?? problem.detail;", filename: designSystem("error-codes.ts") },
    { code: "expect(problem.detail).toBe('x');", filename: uiTest },
  ],
  invalid: [
    { code: "const p = <p>{problem.detail}</p>;", filename: uiFile, errors: [{ messageId: "rawDetail", data: { name: "problem" } }] },
    { code: "toast({ title: query.error.detail });", filename: uiFile, errors: [{ messageId: "rawDetail", data: { name: "error" } }] },
    { code: "const { code, detail } = refusal;", filename: designSystem("dashboard.tsx"), errors: [{ messageId: "rawDetail", data: { name: "refusal" } }] },
    { code: "const text = saveError['detail'];", filename: uiFile, errors: [{ messageId: "rawDetail", data: { name: "saveError" } }] },
  ],
});

jsxTester.run("no-untrusted-note-render", noUntrustedNoteRender, {
  valid: [
    { code: "const body = <ExternalText text={message.body} />;", filename: uiFile },
    { code: "const reply = <AgentProse text={turn.reply} />;", filename: uiFile },
    // Read to leave it out is not a render.
    { code: "const { untrusted_content_note: _note, ...shown } = row;", filename: uiFile },
    { code: 'const WRAPPED = /^<([A-Za-z_]+)( source="external"[^>]*)>/;', filename: designSystem("agent-text.tsx") },
    { code: 'const text = \'<email_body source="external">\\nHi\\n</email_body>\';', filename: designSystem("stories/ExternalText.stories.tsx") },
    { code: 'const sample = wrapExternal("email_body", text); const marker = \'source="external"\';', filename: uiTest },
  ],
  invalid: [
    { code: "const note = <p>{turn.untrusted_content_note}</p>;", filename: uiFile, errors: [{ messageId: "noteRendered", data: { name: "untrusted_content_note" } }] },
    { code: "const note = <Tooltip label={untrustedContentNote} />;", filename: designSystem("disclosure.tsx"), errors: [{ messageId: "noteRendered" }] },
    { code: 'const plain = text.replace(/<email_body source="external">/g, "");', filename: uiFile, errors: [{ messageId: "wrapperMarker" }] },
    { code: "const opener = `<${tag} source=\"external\">`;", filename: uiFile, errors: [{ messageId: "wrapperMarker" }] },
    { code: 'import { wrapExternal } from "@yourfriendaaron/capability";', filename: uiFile, errors: [{ messageId: "wrapperWriter", data: { name: "wrapExternal" } }] },
    { code: "const n = <p>{row.flag_note}</p>;", filename: uiFile, options: [{ notes: ["flag_note"] }], errors: [{ messageId: "noteRendered" }] },
  ],
});

jsxTester.run("no-raf-focus", noRafFocus, {
  valid: [
    { code: "const ref = useFocusOnceRendered(open);", filename: uiFile },
    { code: "const onClick = () => input.current?.focus();", filename: uiFile },
    { code: "useEffect(() => { if (open) dialog.current?.focus(); }, [open]);", filename: uiFile },
    { code: "requestAnimationFrame(() => target.focus());", filename: designSystem("focus.ts") },
    { code: "setTimeout(() => button.focus(), 0);", filename: uiTest },
  ],
  invalid: [
    { code: "requestAnimationFrame(() => ref.current?.focus());", filename: uiFile, errors: [{ messageId: "deferredFocus", data: { deferrer: "requestAnimationFrame" } }] },
    { code: "window.setTimeout(() => { heading.focus(); }, 0);", filename: designSystem("disclosure.tsx"), errors: [{ messageId: "deferredFocus", data: { deferrer: "setTimeout" } }] },
    { code: "save().then(() => { field.focus(); });", filename: uiFile, errors: [{ messageId: "deferredFocus", data: { deferrer: "then" } }] },
    { code: "queueMicrotask(function () { list.querySelector('li')?.focus(); });", filename: uiFile, errors: [{ messageId: "deferredFocus" }] },
  ],
});

jsxTester.run("no-constructed-context-value", noConstructedContextValue, {
  valid: [
    { code: "function Frame() { const value = useMemo(() => ({ zone }), [zone]); return <ZoneContext.Provider value={value}>{children}</ZoneContext.Provider>; }", filename: uiFile },
    { code: "const DEFAULTS = { density: 'compact' }; function Frame() { return <DensityContext value={DEFAULTS}>{children}</DensityContext>; }", filename: uiFile },
    { code: "function Frame() { return <Select value={{ id: 1 }} />; }", filename: uiFile },
    { code: "function Frame() { return <FormContext.Provider value={store}>{children}</FormContext.Provider>; }", filename: designSystem("dashboard.tsx") },
    { code: "function Frame() { return <ThemeContext.Provider value={{ theme }}>{children}</ThemeContext.Provider>; }", filename: uiTest },
    // A function declared at module scope keeps its identity.
    { code: "function announce(text) { say(text); } function Frame() { return <AnnounceContext value={announce}>{children}</AnnounceContext>; }", filename: uiFile },
  ],
  invalid: [
    {
      code: "function Frame() { return <FormContext.Provider value={{ draft, setDraft }}>{children}</FormContext.Provider>; }",
      filename: uiFile,
      errors: [{ messageId: "constructedValue", data: { provider: "FormContext.Provider" } }],
    },
    { code: "function Frame() { const value = { draft, setDraft }; return <FormContext value={value}>{children}</FormContext>; }", filename: uiFile, errors: [{ messageId: "constructedValue", data: { provider: "FormContext" } }] },
    { code: "function Frame() { return <AnnounceProvider value={(text) => say(text)}>{children}</AnnounceProvider>; }", filename: designSystem("theme.tsx"), errors: [{ messageId: "constructedValue" }] },
    { code: "function Frame() { return <ListContext.Provider value={ready ? [a, b] : EMPTY}>{children}</ListContext.Provider>; }", filename: uiFile, errors: [{ messageId: "constructedValue" }] },
    // A function declared in the component and a `let` binding are rebuilt each render too.
    { code: "function Frame() { function announce(text) { say(text); } return <AnnounceContext value={announce}>{children}</AnnounceContext>; }", filename: uiFile, errors: [{ messageId: "constructedValue" }] },
    { code: "function Frame() { let value = { draft }; return <FormContext.Provider value={value}>{children}</FormContext.Provider>; }", filename: uiFile, errors: [{ messageId: "constructedValue" }] },
  ],
});

jsxTester.run("no-playwright-sleep", noPlaywrightSleep, {
  valid: [
    { code: "await expect(page.getByRole('dialog')).toBeVisible(); await motionSettled(page);", filename: "/repo/apps/crm/ui/test/firm.spec.ts" },
    { code: "await expect.poll(() => page.evaluate(() => window.scrollX)).toBe(0);", filename: "/repo/packages/design-system/test/visual/stories.spec.ts" },
    // A vitest file is no Playwright spec.
    { code: "await new Promise((resolve) => setTimeout(resolve, 10));", filename: "/repo/apps/crm/test/capabilities/firm.test.ts" },
    // A timer that only rejects is a deadline on a wait, not a sleep.
    {
      code: "await new Promise((resolve, reject) => { page.once('load', resolve); setTimeout(() => reject(new Error('no load')), 5000); });",
      filename: "/repo/apps/crm/ui/test/firm.spec.ts",
    },
    { code: "await new Promise((_resolve, reject) => setTimeout(reject, 5000));", filename: "/repo/apps/crm/ui/test/firm.spec.ts" },
  ],
  invalid: [
    { code: "await page.waitForTimeout(500);", filename: "/repo/apps/crm/ui/test/firm.spec.ts", errors: [{ messageId: "sleep", data: { call: "page.waitForTimeout" } }] },
    { code: "await new Promise((resolve) => setTimeout(resolve, 100));", filename: "/repo/packages/design-system/test/visual/a11y.spec.ts", errors: [{ messageId: "sleep" }] },
    { code: 'import { setTimeout } from "node:timers/promises"; await setTimeout(200);', filename: "/repo/packages/design-system/test/visual/support.ts", errors: [{ messageId: "sleep" }] },
    { code: "await new Promise((done) => setTimeout(() => { settled = true; done(); }, 100));", filename: "/repo/apps/crm/ui/test/firm.spec.ts", errors: [{ messageId: "sleep" }] },
    { code: 'import * as timers from "node:timers/promises"; await timers.setTimeout(200);', filename: "/repo/apps/crm/ui/test/firm.spec.ts", errors: [{ messageId: "sleep" }] },
    { code: 'import timers from "timers/promises"; await timers.setTimeout(200);', filename: "/repo/apps/crm/ui/test/firm.spec.ts", errors: [{ messageId: "sleep" }] },
    { code: 'import { scheduler } from "node:timers/promises"; await scheduler.wait(200);', filename: "/repo/apps/crm/ui/test/firm.spec.ts", errors: [{ messageId: "sleep" }] },
    // An alias of resolve, and a resolve the rule cannot name, still sleep.
    { code: "await new Promise((resolve) => { const done = resolve; setTimeout(done, 100); });", filename: "/repo/apps/crm/ui/test/firm.spec.ts", errors: [{ messageId: "sleep" }] },
    { code: "await new Promise((...args) => setTimeout(args[0], 100));", filename: "/repo/apps/crm/ui/test/firm.spec.ts", errors: [{ messageId: "sleep" }] },
  ],
});

const unitTest = "/repo/apps/crm/test/capabilities/firm.test.ts";
const sleepCase = (body: string, before = ""): string => `${before}it("a", async () => {\n${body}\n});`;
const pause = "const pause = (ms = 50) => new Promise((resolve) => setTimeout(resolve, ms));\n";
const globalSetup = "/repo/apps/crm/test/live/global-setup.ts";
/** A globalSetup module's bounded until-loop: vi.waitFor and expect.poll throw outside a test. */
const untilReady = "while (!(await ready()) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 250));";

jsxTester.run("no-fixed-wait-in-test", noFixedWaitInTest, {
  valid: [
    // A vitest globalSetup module, named or default export: its polls and sleeps are not reported.
    { code: `export async function setup() { const deadline = Date.now() + 30000; ${untilReady} }`, filename: globalSetup },
    { code: `export default async function () { const deadline = Date.now() + 30000; ${untilReady} return () => {}; }`, filename: globalSetup },
    { code: `const teardown = async () => { await new Promise((r) => setTimeout(r, 100)); };\nexport { teardown };`, filename: globalSetup },
    // A wait on the state, and fake time driven by hand.
    { code: sleepCase("start(); await vi.waitFor(() => expect(done).toBe(true)); await expect.poll(() => done).toBe(true);"), filename: unitTest },
    { code: sleepCase("vi.useFakeTimers(); start(); await vi.advanceTimersByTimeAsync(500); vi.runAllTimers(); expect(done).toBe(true);"), filename: unitTest },
    // Fake timers replace the global setTimeout a sleep resolves through.
    { code: sleepCase("await new Promise((resolve) => setTimeout(resolve, 200));", "beforeEach(() => vi.useFakeTimers());\n"), filename: unitTest },
    // A zero-delay yield, in place or through a helper's 0 or its default of 0.
    { code: sleepCase("await new Promise((resolve) => setTimeout(resolve)); await new Promise((r) => setTimeout(r, 0)); await pause(0);", pause), filename: unitTest },
    { code: sleepCase("await settle();", "const settle = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));\n"), filename: unitTest },
    { code: 'import { setTimeout as sleep } from "node:timers/promises";\n' + sleepCase("await sleep(0);"), filename: unitTest },
    // A timer that only rejects is a deadline, not a sleep.
    { code: sleepCase("await new Promise((_resolve, reject) => setTimeout(reject, 5000));"), filename: unitTest },
    // A stand-in's delay: a method handed to the code, a mock implementation, a named fake handed on, a class member.
    { code: sleepCase("const port = { fetch: async () => { await new Promise((r) => setTimeout(r, 200)); return 1; } }; expect(await run(port)).toBe(1);"), filename: unitTest },
    { code: sleepCase("const fetch = vi.fn().mockImplementation(async () => { await pause(200); return 1; }); expect(await run({ fetch })).toBe(1);", pause), filename: unitTest },
    { code: sleepCase("expect(await run({ fetch: slow })).toBe(1);", "async function slow() { await pause(200); return 1; }\n" + pause), filename: unitTest },
    { code: sleepCase("class Slow { async read() { await pause(100); } } expect(await run(new Slow())).toBe(1);", pause), filename: unitTest },
    // A case about real time says so on the line above the sleep, or above the loop that holds it.
    { code: sleepCase("const waiting = acquire();\n  // real time: the acquire's chance to finish before the case asserts it waits.\n  await pause(300);\n  expect(settled).toBe(false);", pause), filename: unitTest },
    { code: sleepCase("// real time: the soak holds the stack open on the real clock.\n  while (running()) await pause(1000);", pause), filename: unitTest },
    // A Playwright spec's sleeps are no-playwright-sleep's, and source is no test.
    { code: sleepCase("await new Promise((resolve) => setTimeout(resolve, 100));"), filename: "/repo/apps/crm/ui/test/firm.spec.ts" },
    { code: sleepCase("await new Promise((resolve) => setTimeout(resolve, 100)); server.listen(3000);"), filename: "/repo/apps/crm/src/jobs/retry.ts" },
    // Port 0, and a port read at run time.
    { code: sleepCase('server.listen(0, "127.0.0.1"); server.listen({ port: 0 }); serve({ fetch, port: 0 }); server.listen(port);'), filename: unitTest },
  ],
  invalid: [
    { code: sleepCase("start();\n  await new Promise((resolve) => setTimeout(resolve, 200));\n  expect(done).toBe(true);"), filename: unitTest, errors: [{ messageId: "sleep" }] },
    { code: sleepCase("await pause(300);", pause), filename: unitTest, errors: [{ messageId: "sleep", data: { call: "pause(300)" } }] },
    { code: sleepCase("await pause();", pause), filename: unitTest, errors: [{ messageId: "sleep" }] },
    { code: sleepCase("await sleep(10);", "async function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }\n"), filename: unitTest, errors: [{ messageId: "sleep" }] },
    // A helper's own body awaits the sleep, and the helper is only called.
    { code: "async function settleFor() { await new Promise((r) => setTimeout(r, 50)); }\n" + sleepCase("await settleFor();"), filename: unitTest, errors: [{ messageId: "sleep" }] },
    { code: 'import { setTimeout as delay } from "node:timers/promises";\n' + sleepCase("await delay(100);"), filename: unitTest, errors: [{ messageId: "sleep" }] },
    { code: 'import { scheduler } from "node:timers/promises";\n' + sleepCase("await scheduler.wait(100);"), filename: unitTest, errors: [{ messageId: "sleep" }] },
    { code: 'import * as timers from "node:timers/promises";\n' + sleepCase("await timers.setTimeout(100);"), filename: unitTest, errors: [{ messageId: "sleep" }] },
    // timers/promises is never faked, so its sleep still counts under fake timers.
    { code: 'import { setTimeout as delay } from "node:timers/promises";\nvi.useFakeTimers();\n' + sleepCase("await delay(100);"), filename: unitTest, errors: [{ messageId: "sleep" }] },
    // A toFake list that leaves setTimeout real fakes nothing a sleep uses.
    { code: 'vi.useFakeTimers({ toFake: ["Date"] });\n' + sleepCase("await pause(100);", pause), filename: unitTest, errors: [{ messageId: "sleep" }] },
    // A delay bound to a const is still fixed; a hook and a run-now callback are the test's own flow.
    { code: "const SETTLE_MS = 25;\nafterEach(async () => { await new Promise((r) => setTimeout(r, SETTLE_MS)); });", filename: unitTest, errors: [{ messageId: "sleep" }] },
    { code: sleepCase("await Promise.all(items.map(async (item) => { await pause(10); send(item); }));", pause), filename: unitTest, errors: [{ messageId: "sleep" }] },
    // A counted poll: one finding per loop.
    { code: sleepCase("while (!done) await pause(10);\n  for (let i = 0; i < 50; i += 1) { if (done) break; await pause(10); await pause(10); }", pause), filename: unitTest, errors: [{ messageId: "poll" }, { messageId: "poll" }] },
    { code: sleepCase("for (let i = 0; i < 50 && !done(); i++) await act(async () => { await pause(10); });", pause), filename: unitTest, errors: [{ messageId: "poll" }] },
    { code: "export async function until(check) { do { if (await check()) return; await new Promise((r) => setTimeout(r, 10)); } while (true); }", filename: "/repo/apps/crm/test/support/until.ts", errors: [{ messageId: "poll" }] },
    // A globalSetup module keeps its ports reported; a file that exports setup and runs a case is a test file.
    { code: "export async function setup() { server.listen(5432); }", filename: globalSetup, errors: [{ messageId: "port" }] },
    { code: `export function setup() {}\n${sleepCase("while (!done) await pause(10);", pause)}`, filename: unitTest, errors: [{ messageId: "poll" }] },
    // A real time comment covers the statement below it only, never its function or the file.
    { code: sleepCase("// real time: the deadline passes.\n  await pause(300);\n  await pause(300);", pause), filename: unitTest, errors: [{ messageId: "sleep", line: 5 }] },
    { code: "// real time: the poll gives up at a wall-clock deadline.\n" + sleepCase("const deadline = Date.now() + 1000;\n  while (!done && Date.now() < deadline) await pause(10);", pause), filename: unitTest, errors: [{ messageId: "poll" }] },
    // A fixed port, written in place, as an option or through a const, in a Playwright spec too.
    { code: sleepCase('server.listen(3000, "127.0.0.1"); server.listen({ host: "127.0.0.1", port: 4010 });'), filename: unitTest, errors: [{ messageId: "port", data: { port: "3000" } }, { messageId: "port", data: { port: "4010" } }] },
    { code: "const PORT = 8787;\n" + sleepCase("serve({ fetch: app.fetch, port: PORT });"), filename: "/repo/apps/crm/ui/test/firm.spec.ts", errors: [{ messageId: "port", data: { port: "8787" } }] },
  ],
});
