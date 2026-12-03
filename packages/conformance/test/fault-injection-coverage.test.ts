/**
 * `WF-26`'s check: an app that exports an agent definition has a test that
 * imports the shared fault-injection runner and names every mode the
 * definitions declare. A tree missing a mode fails naming the app and the
 * mode; one with no runner test fails; a mode split by `heldRows` and
 * `restRows` passes only when each part runs once over the same runtime and
 * definitions; an app with no agent definition passes; this repository's own
 * packages pass, and fail with one held file deleted.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
// Its own subpath: it parses with `typescript`.
import { FAULT_INJECTION_MODULE, checkFaultInjectionCoverage } from "../src/fault-injection-coverage.js";
import { expectCites } from "./corpus.js";

const definition = (modes: string) => `
import type { AgentDefinition } from "@yourfriendaaron/capability";
export const LAB_REPRODUCER: AgentDefinition = {
  name: "lab_reproducer",
  version: "1.0.0",
  app: "lab",
  authority_modes: [${modes}],
  offered_capabilities: ["lab.read_sample"],
} as AgentDefinition;
`;

const runnerTest = (modes: string) => `
import { runFaultInjection } from "${FAULT_INJECTION_MODULE}";
import { LAB_REPRODUCER } from "../src/agents/lab-reproducer.js";
it("drives the runner", async () => {
  await runFaultInjection({ runtime, definitions: [LAB_REPRODUCER], modes: [${modes}] });
});
`;

/** A runner test in `apps/lab/test/` over the lab reproducer and the lab runtime it imports, in `mode`, whose call passes `rows`, or no rows. */
const partTest = (mode: string, rows?: string) => `
import { ${rows === undefined ? "" : `${rows}, `}runFaultInjection } from "${FAULT_INJECTION_MODULE}";
import { LAB_REPRODUCER } from "../src/agents/lab-reproducer.js";
import { lab } from "./apps.js";
it("drives the runner", async () => {
  await runFaultInjection({ runtime: lab, definitions: [LAB_REPRODUCER], modes: ["${mode}"]${rows === undefined ? "" : `, rows: ${rows}`} });
});
`;

const tree = (files: Record<string, string>): Map<string, string> => new Map(Object.entries(files));

describe("checkFaultInjectionCoverage", () => {
  it("fails an app whose runner test passes only one of the modes its definition declares, naming the app and the mode", () => {
    const verdict = checkFaultInjectionCoverage({
      files: tree({
        "apps/lab/src/agents/lab-reproducer.ts": definition(`"on_request", "mandated"`),
        "apps/lab/test/fault-injection.test.ts": runnerTest(`"on_request"`),
      }),
    });
    expect(verdict.ok).toBe(false);
    expect(verdict.findings).toHaveLength(1);
    expect(verdict.findings[0]).toMatchObject({ app: "apps/lab", missing: ["mandated"], definitions: [{ name: "lab_reproducer", file: "apps/lab/src/agents/lab-reproducer.ts" }] });
    expect(verdict.findings[0]?.message).toContain("apps/lab declares 'mandated' in lab_reproducer");
    expectCites(verdict.findings[0]?.message ?? "", "checkFaultInjectionCoverage", ["WF-26"]);
  });

  it("a mode named only in an assertion fails", () => {
    const verdict = checkFaultInjectionCoverage({
      files: tree({
        "apps/lab/src/agents/lab-reproducer.ts": definition(`"on_request", "mandated"`),
        "apps/lab/test/fault-injection.test.ts": `${runnerTest(`"on_request"`)}\nexpect(report.results.map((row) => row.mode)).not.toContain("mandated");\n`,
      }),
    });
    expect(verdict.findings.map((finding) => finding.missing)).toEqual([["mandated"]]);
  });

  it("reads the modes of a call under a namespace import, or an aliased binding", () => {
    const verdict = checkFaultInjectionCoverage({
      files: tree({
        "apps/lab/src/agents/lab-reproducer.ts": definition(`"on_request", "mandated"`),
        "apps/lab/test/a.test.ts": `import * as runner from "${FAULT_INJECTION_MODULE}";\nawait runner.runFaultInjection({ runtime, definitions: [LAB_REPRODUCER], modes: ["on_request"] });\n`,
        "apps/lab/test/b.test.ts": `import { runFaultInjection as drive } from "${FAULT_INJECTION_MODULE}";\nawait drive({ runtime, definitions: [LAB_REPRODUCER], modes: ["mandated"] } as const);\n`,
      }),
    });
    expect(verdict.findings).toEqual([]);
  });

  it("passes once the test names every declared mode", () => {
    const verdict = checkFaultInjectionCoverage({
      files: tree({
        "apps/lab/src/agents/lab-reproducer.ts": definition(`"on_request", "mandated"`),
        "apps/lab/test/fault-injection.test.ts": runnerTest(`"on_request", "mandated"`),
      }),
    });
    expect(verdict.findings).toEqual([]);
  });

  it("fails an app with agent definitions and no test importing the runner", () => {
    const verdict = checkFaultInjectionCoverage({
      files: tree({
        "apps/lab/src/agents/lab-reproducer.ts": definition(`"on_request"`),
        // Names the mode, but never imports the runner.
        "apps/lab/test/agents.test.ts": `it("declares on_request", () => expect(LAB_REPRODUCER.authority_modes).toEqual(["on_request"]));`,
      }),
    });
    expect(verdict.findings).toHaveLength(1);
    expect(verdict.findings[0]).toMatchObject({ app: "apps/lab", missing: ["on_request"] });
    expect(verdict.findings[0]?.message).toContain(`no test of it imports ${FAULT_INJECTION_MODULE}`);
    expectCites(verdict.findings[0]?.message ?? "", "checkFaultInjectionCoverage", ["WF-26"]);
  });

  it("does not count another app's runner test", () => {
    const verdict = checkFaultInjectionCoverage({
      files: tree({
        "apps/lab/src/agents/lab-reproducer.ts": definition(`"on_request"`),
        "apps/desk/test/fault-injection.test.ts": runnerTest(`"on_request"`),
      }),
    });
    expect(verdict.findings.map((finding) => finding.app)).toEqual(["apps/lab"]);
  });

  it("passes a mode split across two files by heldRows and restRows, and fails it once its held file is deleted", () => {
    const split = {
      "apps/lab/src/agents/lab-reproducer.ts": definition(`"on_request"`),
      "apps/lab/test/fault-injection.on-request.test.ts": partTest("on_request", "restRows"),
      "apps/lab/test/fault-injection.on-request.held.test.ts": partTest("on_request", "heldRows"),
    };
    expect(checkFaultInjectionCoverage({ files: tree(split) }).findings).toEqual([]);

    const withoutHeld = Object.fromEntries(Object.entries(split).filter(([path]) => !path.endsWith(".held.test.ts")));
    const verdict = checkFaultInjectionCoverage({ files: tree(withoutHeld) });
    expect(verdict.ok).toBe(false);
    expect(verdict.findings).toHaveLength(2);
    expect(verdict.findings[0]).toMatchObject({ app: "apps/lab", missing: ["on_request"], files: ["apps/lab/test/fault-injection.on-request.test.ts"] });
    expect(verdict.findings[0]?.message).toContain("pass restRows and no call passes heldRows, so the held reservation rows run nowhere");
    expectCites(verdict.findings[0]?.message ?? "", "checkFaultInjectionCoverage", ["WF-26"]);
    // Nor is the mode driven whole, so the declared mode fails as well.
    expect(verdict.findings[1]).toMatchObject({ app: "apps/lab", missing: ["on_request"] });
    expect(verdict.findings[1]?.message).toContain("apps/lab declares 'on_request' in lab_reproducer");
  });

  it("fails a held file whose rest file is gone, even in an app that exports no agent definition", () => {
    const verdict = checkFaultInjectionCoverage({ files: tree({ "packages/fixture/test/x.held.test.ts": partTest("mandated", "heldRows") }) });
    expect(verdict.findings).toHaveLength(1);
    expect(verdict.findings[0]).toMatchObject({ app: "packages/fixture", missing: ["mandated"], files: ["packages/fixture/test/x.held.test.ts"] });
    expect(verdict.findings[0]?.message).toContain("pass heldRows and no call passes restRows, so every other row runs nowhere");
  });

  it("fails a mode whose rows run twice: a part passed in two files, or a part beside a whole run", () => {
    const twice = checkFaultInjectionCoverage({
      files: tree({
        "apps/lab/src/agents/lab-reproducer.ts": definition(`"on_request"`),
        "apps/lab/test/a.test.ts": partTest("on_request", "restRows"),
        "apps/lab/test/a.held.test.ts": partTest("on_request", "heldRows"),
        "apps/lab/test/b.held.test.ts": partTest("on_request", "heldRows"),
      }),
    });
    expect(twice.findings.map((finding) => [finding.files, finding.message.includes("drive some of its rows more than once")])).toEqual([
      [["apps/lab/test/a.held.test.ts", "apps/lab/test/a.test.ts", "apps/lab/test/b.held.test.ts"], true],
      [undefined, false],
    ]);

    const beside = checkFaultInjectionCoverage({
      files: tree({
        "apps/lab/src/agents/lab-reproducer.ts": definition(`"on_request"`),
        "apps/lab/test/a.test.ts": partTest("on_request"),
        "apps/lab/test/a.held.test.ts": partTest("on_request", "heldRows"),
      }),
    });
    expect(beside.findings[0]?.message).toContain("drive some of its rows more than once");
  });

  it("does not pair parts over a different runtime or definitions, nor count a call with rows of its own", () => {
    const verdict = checkFaultInjectionCoverage({
      files: tree({
        "apps/lab/src/agents/lab-reproducer.ts": definition(`"on_request", "mandated"`),
        "apps/lab/test/a.test.ts": partTest("on_request", "restRows"),
        "apps/lab/test/b.held.test.ts": partTest("on_request", "heldRows").replace("runtime: lab", "runtime: desk"),
        "apps/lab/test/c.test.ts": runnerTest(`"mandated"`).replace("modes: [", 'rows: (row) => row.point === "dispatch", modes: ['),
      }),
    });
    expect(verdict.findings.map((finding) => finding.missing)).toEqual([["on_request"], ["on_request"], ["on_request", "mandated"]]);
  });

  it("pairs parts only over the same runtime and definitions: a value defined in each file never pairs across files, an imported one pairs by its origin", () => {
    const local = (rows: string, value: string) => `
import { ${rows}, runFaultInjection } from "${FAULT_INJECTION_MODULE}";
import { LAB_REPRODUCER } from "../src/agents/lab-reproducer.js";
const runtime = ${value};
it("drives the runner", async () => {
  await runFaultInjection({ runtime, definitions: [LAB_REPRODUCER], modes: ["on_request"], rows: ${rows} });
});
`;
    const definitionFile = { "apps/lab/src/agents/lab-reproducer.ts": definition(`"on_request"`) };
    const apart = checkFaultInjectionCoverage({
      files: tree({ ...definitionFile, "apps/lab/test/a.test.ts": local("restRows", "labRuntime()"), "apps/lab/test/a.held.test.ts": local("heldRows", "deskRuntime()") }),
    });
    expect(apart.findings.map((finding) => finding.files)).toEqual([["apps/lab/test/a.held.test.ts"], ["apps/lab/test/a.test.ts"], undefined]);

    const imported = (rows: string, from: string) => `
import { ${rows}, runFaultInjection } from "${FAULT_INJECTION_MODULE}";
import { LAB_REPRODUCER as reproducer } from "${from}agents/lab-reproducer.js";
import { lab as runtime } from "${from.replace("src/", "test/")}apps.js";
it("drives the runner", async () => {
  await runFaultInjection({ runtime, definitions: [reproducer], modes: ["on_request"], rows: ${rows} });
});
`;
    const paired = checkFaultInjectionCoverage({
      files: tree({ ...definitionFile, "apps/lab/test/a.test.ts": imported("restRows", "../src/"), "apps/lab/test/deep/a.held.test.ts": imported("heldRows", "../../src/") }),
    });
    expect(paired.findings).toEqual([]);
  });

  it("keys a name by the declaration in scope where the call reads it: a local that shadows an import pairs with nothing in another file", () => {
    const shadowed = `
import { restRows, runFaultInjection } from "${FAULT_INJECTION_MODULE}";
import { LAB_REPRODUCER } from "../src/agents/lab-reproducer.js";
import { lab } from "./apps.js";
it("drives the runner", async () => {
  const lab = { app: "lab", compose: () => other };
  await runFaultInjection({ runtime: lab, definitions: [LAB_REPRODUCER], modes: ["on_request"], rows: restRows });
});
`;
    const verdict = checkFaultInjectionCoverage({
      files: tree({ "apps/lab/src/agents/lab-reproducer.ts": definition(`"on_request"`), "apps/lab/test/a.test.ts": shadowed, "apps/lab/test/a.held.test.ts": partTest("on_request", "heldRows") }),
    });
    expect(verdict.findings.map((finding) => finding.files)).toEqual([["apps/lab/test/a.held.test.ts"], ["apps/lab/test/a.test.ts"], undefined]);
  });

  it("never pairs two calls whose runtime is built by a call, even in one file: each call builds its own", () => {
    const built = `
import { heldRows, restRows, runFaultInjection } from "${FAULT_INJECTION_MODULE}";
import { LAB_REPRODUCER } from "../src/agents/lab-reproducer.js";
import { makeLab } from "./apps.js";
it("drives the runner", async () => {
  await runFaultInjection({ runtime: makeLab(), definitions: [LAB_REPRODUCER], modes: ["on_request"], rows: restRows });
  await runFaultInjection({ runtime: makeLab(), definitions: [LAB_REPRODUCER], modes: ["on_request"], rows: heldRows });
});
`;
    const verdict = checkFaultInjectionCoverage({ files: tree({ "apps/lab/src/agents/lab-reproducer.ts": definition(`"on_request"`), "apps/lab/test/a.test.ts": built }) });
    expect(verdict.findings.map((finding) => [finding.files, finding.missing])).toEqual([
      [["apps/lab/test/a.test.ts"], ["on_request"]],
      [["apps/lab/test/a.test.ts"], ["on_request"]],
      [undefined, ["on_request"]],
    ]);
  });

  it("fails a mode driven whole twice over the same runtime and definitions", () => {
    const verdict = checkFaultInjectionCoverage({
      files: tree({ "apps/lab/src/agents/lab-reproducer.ts": definition(`"on_request"`), "apps/lab/test/a.test.ts": partTest("on_request"), "apps/lab/test/b.test.ts": partTest("on_request") }),
    });
    expect(verdict.findings.map((finding) => [finding.files, finding.missing, finding.message.includes("drive some of its rows more than once")])).toEqual([
      [["apps/lab/test/a.test.ts", "apps/lab/test/b.test.ts"], ["on_request"], true],
      [undefined, ["on_request"], false],
    ]);
  });

  it("passes an app with no agent definition, and a definition held only in a test or fixture", () => {
    const verdict = checkFaultInjectionCoverage({
      files: tree({
        "apps/desk/src/capabilities/notes.ts": "export const notes = { authority_modes: ['on_request'] };",
        "apps/desk/test/agents.test.ts": definition(`"on_request"`),
        "packages/conformance/test/fixtures/app/src/agent.ts": definition(`"mandated"`),
      }),
    });
    expect(verdict.ok).toBe(true);
  });

  it("reads one app's files relative to its directory", () => {
    const verdict = checkFaultInjectionCoverage({
      files: tree({ "src/agents/lab-reproducer.ts": definition(`"own_account"`), "test/x.test.ts": runnerTest(`"on_request"`) }),
      prefix: "apps/lab/",
    });
    expect(verdict.findings[0]).toMatchObject({ app: "apps/lab", missing: ["own_account"] });
  });

  it("passes this repository's packages", () => {
    const root = fileURLToPath(new URL("../../../", import.meta.url));
    const files = new Map<string, string>();
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== "node_modules" && entry.name !== "dist") walk(full);
        } else if (/\.[cm]?tsx?$/.test(entry.name)) {
          files.set(relative(root, full).split("\\").join("/"), readFileSync(full, "utf8"));
        }
      }
    };
    walk(join(root, "packages"));
    // The fixture's grant watcher is the agent definition this repository exports.
    expect([...files.keys()]).toContain("packages/kernel-fixture/src/agents/grant-watcher.ts");
    const verdict = checkFaultInjectionCoverage({ files });
    expect(verdict.report).toBe("Fault-injection coverage: every app exporting an agent definition drives the runner in each mode it declares, and every mode a suite drives runs each row once.");
    // Not vacuous: without the fixture's runner tests, the fixture fails.
    const without = new Map([...files].filter(([path]) => !/^packages\/kernel-fixture\/test\/fault-injection\.[^/]+\.test\.ts$/.test(path)));
    expect(checkFaultInjectionCoverage({ files: without }).findings.map((finding) => finding.app)).toEqual(["packages/kernel-fixture"]);
    // Nor vacuous for a split: with one held file deleted, its rest file is named.
    const held = "packages/kernel-fixture/test/fault-injection.funding-on-request.held.test.ts";
    expect([...files.keys()]).toContain(held);
    const withoutHeld = checkFaultInjectionCoverage({ files: new Map([...files].filter(([path]) => path !== held)) });
    expect(withoutHeld.findings.map((finding) => [finding.app, finding.missing, finding.files])).toEqual([
      ["packages/kernel-fixture", ["on_request"], ["packages/kernel-fixture/test/fault-injection.funding-on-request.test.ts"]],
    ]);
  });
});
