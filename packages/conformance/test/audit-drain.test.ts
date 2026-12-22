import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkAuditDrain, workspacePackages } from "../src/audit-drain.js";

const root = `import { createInvoker, createKernelAuditEmitter } from "@yourfriendaaron/capability";
import { createPgAuditOutbox } from "@yourfriendaaron/runtime-pg";
export const invoke = createInvoker({ ...ports, audit, outbox: createPgAuditOutbox(config) });`;
const job = `const drain = createOutboxDrain({ outbox: reader, emitter, logger, now }); await drain();`;

describe("checkAuditDrain", () => {
  it("passes an app whose composition root wires an outbox and whose drain job builds the drain", () => {
    const files = new Map([["server.ts", root], ["jobs/audit-drain.ts", job]]);
    expect(checkAuditDrain({ app: "crm", files }).ok).toBe(true);
  });

  it("fails an app that wires an outbox and ships no drain job, citing AUD-10", () => {
    const verdict = checkAuditDrain({ app: "crm", files: new Map([["server.ts", root]]) });
    expect(verdict.findings.map((finding) => finding.file)).toEqual(["apps/crm/src/server.ts"]);
    expect(verdict.report).toContain("apps/crm/src/jobs/audit-drain.ts");
    expect(verdict.report).toContain("AUD-10 (");
  });

  it("fails a drain job that does not build the drain with createOutboxDrain", () => {
    const own = "for (const row of await rows()) { await send(row); } // createOutboxDrain is not used";
    const verdict = checkAuditDrain({ app: "crm", files: new Map([["server.ts", root], ["jobs/audit-drain.ts", own]]) });
    expect(verdict.findings.map((finding) => finding.file)).toEqual(["apps/crm/src/jobs/audit-drain.ts"]);
  });

  it("passes a job that runs runtime-pg's drain, or reaches either drain through a helper or a workspace package, and fails one whose imports drain nothing", () => {
    const shared = new Map([
      ["package.json", "{}"],
      ["src/index.ts", 'export { runAuditDrain } from "./drain.js";\nexport { formatLag } from "./format.js";'],
      ["src/drain.ts", 'import { drainAuditOutboxToKernel } from "@yourfriendaaron/runtime-pg";\nexport const runAuditDrain = (deps) => drainAuditOutboxToKernel({ ...deps, deliveredRetentionSeconds: 86400 });'],
      ["src/format.ts", "export function formatLag(seconds) { return `${seconds}s`; }"],
    ]);
    const workspace = (specifier: string) => (specifier === "@acme/audit" ? { key: "/repo/packages/audit", files: shared, entry: "src/index.ts" } : undefined);
    const passes = (jobText: string, more: [string, string][] = []): boolean =>
      checkAuditDrain({ app: "crm", files: new Map([["server.ts", root], ["jobs/audit-drain.ts", jobText], ...more]), workspace }).ok;

    expect(passes("export const run = () => drainAuditOutboxToKernel({ client, kernelIssuer, serviceToken, logger, deliveredRetentionSeconds: 86400 });")).toBe(true);
    expect(passes('import { drainAll } from "../lib/drain.js";\nexport const run = drainAll;', [["lib/drain.ts", "export function drainAll() { return createOutboxDrain(deps)(); }"]])).toBe(true);
    expect(passes('import { runAuditDrain } from "@acme/audit";\nexport const run = () => runAuditDrain(deps);')).toBe(true);
    expect(passes('import * as audit from "@acme/audit";\nexport const run = () => audit.runAuditDrain(deps);')).toBe(true);
    // Another export of the same package, an import never used, and a package the resolver does not name: no drain is reached.
    expect(passes('import { formatLag } from "@acme/audit";\nexport const run = () => formatLag(1);')).toBe(false);
    expect(passes('import { runAuditDrain } from "@acme/audit";\nexport const run = () => undefined;')).toBe(false);
    expect(passes('import { runAuditDrain } from "@acme/other";\nexport const run = () => runAuditDrain(deps);')).toBe(false);
  });

  it("follows a workspace package installed in the repository, its src/ where it is unbuilt, and never a package from the store", () => {
    const repo = mkdtempSync(join(tmpdir(), "audit-drain-"));
    try {
      const write = (path: string, text: string): void => {
        mkdirSync(dirname(join(repo, path)), { recursive: true });
        writeFileSync(join(repo, path), text);
      };
      const drains = 'import { createOutboxDrain } from "@yourfriendaaron/capability";\nexport function runAuditDrain(deps) { return createOutboxDrain(deps)(); }';
      for (const dir of ["packages/audit", "node_modules/.pnpm/@acme+published@1.0.0/node_modules/@acme/published"]) {
        write(`${dir}/package.json`, JSON.stringify({ exports: { ".": { types: "./dist/index.d.ts", default: "./dist/index.js" } } }));
        write(`${dir}/src/index.ts`, drains);
      }
      mkdirSync(join(repo, "apps/crm/node_modules/@acme"), { recursive: true });
      symlinkSync(join(repo, "packages/audit"), join(repo, "apps/crm/node_modules/@acme/audit"));
      symlinkSync(join(repo, "node_modules/.pnpm/@acme+published@1.0.0/node_modules/@acme/published"), join(repo, "apps/crm/node_modules/@acme/published"));
      const verdict = (name: string) =>
        checkAuditDrain({
          app: "crm",
          files: new Map([["server.ts", root], ["jobs/audit-drain.ts", `import { runAuditDrain } from "@acme/${name}";\nawait runAuditDrain(deps);`]]),
          workspace: workspacePackages(repo, "apps/crm"),
        }).ok;
      expect(verdict("audit")).toBe(true);
      expect(verdict("published")).toBe(false);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("passes a read-only app that wires no outbox, and one that only mentions it in a comment", () => {
    const reads = "export const invoke = createInvoker({ ...ports, audit }); // no outbox: reads only";
    expect(checkAuditDrain({ files: new Map([["server.ts", reads]]) }).ok).toBe(true);
    expect(checkAuditDrain({ files: new Map([["domain/billing/invoice.ts", "export const x = 1;"]]) }).ok).toBe(true);
  });

  it("reads no outbox out of a string's prose, and still reads one a name, a member, an import path or an INSERT wires", () => {
    const at = (text: string) => checkAuditDrain({ app: "crm", files: new Map([["server.ts", text]]) }).ok;
    for (const prose of ['logger.internal("startup", { note: "reads only, no outbox here" });', "const help = `No outbox: ${app} stages nothing`;", "const page = '/help/what-is-an-outbox';"]) {
      expect(at(`${prose}\nexport const invoke = createInvoker({ ...ports, audit });`), prose).toBe(true);
    }
    for (const wired of [
      "createInvoker({ ...ports, outbox });",
      'createInvoker({ ...ports, "outbox": staging });',
      'ports["outbox"] = staging;',
      "createInvoker(withAuditOutbox(ports));",
      'import { staging } from "./audit-outbox.js"; createInvoker(staging);',
      'export { staging } from "./audit-outbox.js";',
      'const { staging } = await import("./audit-outbox.js");',
      'const { staging } = require("./audit-outbox.js");',
      'createInvoker(stageTo("audit_outbox"));',
      'createInvoker(stageTo("crm.audit_outbox"));',
      'const stage = (tx, row) => tx.query("INSERT INTO crm.audit_outbox (envelope) VALUES ($1)", [row]);',
      "const stage = (tx, row) => tx.query(`INSERT INTO ${schema}.audit_outbox (envelope) VALUES ($1)`, [row]);",
    ]) {
      expect(at(wired), wired).toBe(false);
    }
  });

  it("refuses an app that builds an invoker where no composition root is named, by file and rule", () => {
    const verdict = checkAuditDrain({ app: "crm", files: new Map([["main.ts", root]]) });
    expect(verdict.ok).toBe(false);
    expect(verdict.report).toMatch(/apps\/crm\/src\/main\.ts builds an invoker.*AUD-10 \(/);
  });

  it("passes the kernel, whose outbox port appends each row straight into its own log", () => {
    const kernel = `const outbox = { async stage(args) { await appendAuditEntry(createAuditStore(args.unit.handle), args.envelope); } };
export const invoke = createInvoker({ ...ports, audit, outbox });`;
    expect(checkAuditDrain({ app: "kernel", files: new Map([["server.ts", kernel]]) }).ok).toBe(true);
    // Another app that names the same appender still owes a drain, and so does a kernel that stages for one.
    expect(checkAuditDrain({ app: "crm", files: new Map([["server.ts", kernel]]) }).ok).toBe(false);
    expect(checkAuditDrain({ app: "kernel", files: new Map([["server.ts", root]]) }).ok).toBe(false);
    // An appender mentioned only in a comment is not a call.
    const mentioned = `${root}\n// appendAuditEntry(store, row) is the kernel's door`;
    expect(checkAuditDrain({ app: "kernel", files: new Map([["server.ts", mentioned]]) }).ok).toBe(false);
  });

  it("takes the in-process appender from the option, for a kernel under another name", () => {
    const own = `const outbox = { stage: (args) => writeOwnLog(args.unit, args.envelope) };
export const invoke = createInvoker({ ...ports, audit, outbox });`;
    const files = new Map([["runtime.ts", own]]);
    expect(checkAuditDrain({ app: "kernel", files, compositionRoot: ["runtime.ts"] }).ok).toBe(false);
    expect(checkAuditDrain({ app: "core", files, compositionRoot: ["runtime.ts"], inProcessAppend: ["writeOwnLog"] }).ok).toBe(true);
    // An empty list turns the kernel's default off.
    const kernel = new Map([["server.ts", "const outbox = { stage: (a) => appendAuditEntry(s, a.envelope) }; createInvoker({ outbox });"]]);
    expect(checkAuditDrain({ app: "kernel", files: kernel, inProcessAppend: [] }).ok).toBe(false);
  });

  it("reads the paths it is handed", () => {
    const files = new Map([["main.ts", root], ["worker.ts", job]]);
    expect(checkAuditDrain({ files, compositionRoot: ["main.ts"], drain: ["worker.ts"] }).ok).toBe(true);
    expect(checkAuditDrain({ files, compositionRoot: ["main.ts"] }).ok).toBe(false);
  });
});
