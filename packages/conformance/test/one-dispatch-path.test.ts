/**
 * The one dispatch path (as-fsy.11, `DATA-14`): a tree where
 * `EffectsPort.send` is reached anywhere but the pipeline's step 7b and the
 * held-effect drain fails, naming the file and line; a dispatch module that
 * sends without the dispatch check fails; this repository's own packages pass.
 */
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DISPATCH_MODULES, SEND_MODULE, checkDispatchReach, readSourceTree } from "../src/source-reach.js";
import { expectCites } from "./corpus.js";

const PIPELINE = "packages/capability/src/pipeline.ts";
const DRAIN = "packages/capability/src/held-effect-drain.ts";

const pipeline = `
import { checkDispatch } from "./dispatch.js";
export async function step7b(ports, effect, ctx) {
  const verdict = await checkDispatch({ ports, effect });
  if (verdict.kind === "hold") return;
  await ports.effects!.send(effect, ctx);
}`;

const drain = `
import { introspectForDispatch } from "./dispatch.js";
export function createHeldEffectDrain(deps) {
  const send = (held) => deps.effects.send(held.effect, ctx);
  return async () => {
    const { verdict } = await introspectForDispatch({ envelope: deps.envelope });
    if (verdict.kind === "pass") await send(held);
  };
}`;

const tree = (extra: Record<string, string>): Map<string, string> =>
  new Map(Object.entries({ [PIPELINE]: pipeline, [DRAIN]: drain, ...extra }));

describe("checkDispatchReach", () => {
  it("passes a tree whose only sends are step 7b and the drain, each after the check", () => {
    const verdict = checkDispatchReach({ files: tree({ "packages/capability/src/other.ts": "export const send = (x) => x.send();" }) });
    expect(verdict.findings).toEqual([]);
    expect(verdict.ok).toBe(true);
  });

  it.each([
    ["a direct call on the port", "export async function f(ports, e, c) {\n  await ports.effects.send(e, c);\n}", 2],
    ["a non-null and parenthesized port", "export async function f(ports, e, c) {\n  await (ports.effects!).send(e, c);\n}", 2],
    ["a port by its type", 'import type { EffectsPort } from "x";\nexport async function f(fx: EffectsPort, e, c) {\n  await fx.send(e, c);\n}', 3],
    ["send passed on uncalled", "export function f(deps) {\n  return [1].map(deps.effectsPort.send);\n}", 2],
    ["send destructured", "export function f(ports) {\n  const { send } = ports.effects;\n  return send;\n}", 2],
    ["send by string key", 'export function f(effects) {\n  return effects["send"]({}, {});\n}', 2],
  ])("fails %s outside a dispatch module, citing DATA-14", (_name, text, line) => {
    const verdict = checkDispatchReach({ files: tree({ "apps/desk/src/capabilities/notify.ts": text }) });
    expect(verdict.ok).toBe(false);
    expect(verdict.findings).toHaveLength(1);
    expect(verdict.findings[0]).toMatchObject({ file: "apps/desk/src/capabilities/notify.ts", line });
    expect(verdict.findings[0]?.message).toContain("outside the one dispatch path");
    expectCites(verdict.findings[0]?.message ?? "", "checkDispatchReach", ["DATA-14"]);
  });

  it("fails a dispatch module that sends and calls no dispatch check", () => {
    const unchecked = "export async function step7b(ports, e, c) {\n  await ports.effects!.send(e, c);\n}";
    const verdict = checkDispatchReach({ files: tree({ [PIPELINE]: unchecked }) });
    expect(verdict.findings).toHaveLength(1);
    expect(verdict.findings[0]?.message).toContain("calls none of checkDispatch, introspectForDispatch");
  });

  it("lets the one send module reach EffectsPort.send unchecked, and holds a dispatchEffect call to the dispatch modules", () => {
    const sendModule = "export async function dispatchEffect({ effect, ports, context }) {\n  return ports.effects.send(effect, context);\n}";
    const caller = 'import { dispatchEffect } from "@yourfriendaaron/capability";\nexport async function f(ports, effect) {\n  await dispatchEffect({ effect, ports });\n}';
    const viaSend = `
import { checkDispatch } from "./dispatch.js";
export async function step7b(ports, effect, ctx) {
  const verdict = await checkDispatch({ ports, effect });
  if (verdict.kind === "hold") return;
  await dispatchEffect({ effect, ports, context: ctx });
}`;
    expect(checkDispatchReach({ files: tree({ [SEND_MODULE]: sendModule, [PIPELINE]: viaSend }) }).findings).toEqual([]);
    const outside = checkDispatchReach({ files: tree({ [SEND_MODULE]: sendModule, "apps/desk/src/jobs/notify.ts": caller }) });
    expect(outside.findings).toEqual([expect.objectContaining({ file: "apps/desk/src/jobs/notify.ts", line: 3 })]);
    const unchecked = checkDispatchReach({ files: tree({ [PIPELINE]: "export async function step7b(ports, effect) {\n  await dispatchEffect({ effect, ports });\n}" }) });
    expect(unchecked.findings[0]?.message).toContain("calls none of checkDispatch, introspectForDispatch");
  });

  it("reads dispatchEffect under an aliased import or as a member as a reach", () => {
    const aliased = 'import { dispatchEffect as sendOne } from "@yourfriendaaron/capability";\nexport async function f(ports, effect) {\n  await sendOne({ effect, ports });\n}';
    const member = 'import * as capability from "@yourfriendaaron/capability";\nexport async function g(ports, effect) {\n  await capability.dispatchEffect({ effect, ports });\n}';
    const verdict = checkDispatchReach({ files: tree({ "apps/desk/src/jobs/aliased.ts": aliased, "apps/desk/src/jobs/member.ts": member }) });
    expect(verdict.findings).toEqual([
      expect.objectContaining({ file: "apps/desk/src/jobs/aliased.ts", line: 3 }),
      expect.objectContaining({ file: "apps/desk/src/jobs/member.ts", line: 3 }),
    ]);
  });

  it("reads dispatchEffect re-exported under or as an alias, by a literal key, read uncalled or destructured from a dynamic import as a reach", () => {
    const files = {
      "apps/desk/src/effects.ts": 'export { dispatchEffect as sendOne } from "@yourfriendaaron/capability";',
      "apps/desk/src/minted.ts": 'export { mySender as dispatchEffect } from "./my-sender.js";',
      "apps/desk/src/jobs/keyed.ts": 'import * as capability from "@yourfriendaaron/capability";\nexport const f = (ports, effect) =>\n  capability["dispatchEffect"]({ effect, ports });',
      "apps/desk/src/jobs/read.ts": 'import * as capability from "@yourfriendaaron/capability";\nexport const f = (ports, effect) =>\n  capability.dispatchEffect.call(null, { effect, ports });',
      "apps/desk/src/jobs/dynamic.ts": 'export async function f(ports, effect) {\n  const { dispatchEffect: fx } = await import("@yourfriendaaron/capability");\n  await fx({ effect, ports });\n}',
    };
    const verdict = checkDispatchReach({ files: tree(files) });
    expect(verdict.findings.map((finding) => [finding.file, finding.line])).toEqual([
      ["apps/desk/src/effects.ts", 1],
      ["apps/desk/src/jobs/dynamic.ts", 2],
      ["apps/desk/src/jobs/keyed.ts", 3],
      ["apps/desk/src/jobs/read.ts", 3],
      ["apps/desk/src/minted.ts", 1],
    ]);
  });

  it("allows no module in an app's tree, where the dispatch modules live in the installed package", () => {
    const verdict = checkDispatchReach({ files: new Map([["jobs/drain.ts", drain]]), effects: [], prefix: "apps/desk/src/" });
    expect(verdict.findings.map((finding) => finding.file)).toEqual(["apps/desk/src/jobs/drain.ts"]);
  });

  it("skips tests, fixtures and declaration files", () => {
    const send = "export const f = (ports) => ports.effects.send();";
    const verdict = checkDispatchReach({
      files: tree({
        "packages/capability/test/effects.ts": send,
        "packages/conformance/test/fixtures/x/src/a.ts": send,
        "packages/capability/src/a.test.ts": send,
        "packages/capability/src/a.d.ts": send,
      }),
    });
    expect(verdict.ok).toBe(true);
  });

  it("passes this repository's packages", () => {
    const root = fileURLToPath(new URL("../../", import.meta.url));
    const files = new Map<string, string>();
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const src = `${root}${entry.name}/src`;
      let found: Map<string, string>;
      try {
        found = readSourceTree(src);
      } catch {
        continue;
      }
      for (const [path, text] of found) files.set(`packages/${entry.name}/src/${path}`, text);
    }
    for (const module of DISPATCH_MODULES) expect(files.has(module), module).toBe(true);
    const verdict = checkDispatchReach({ files });
    expect(verdict.report).toBe("One dispatch path: every EffectsPort.send is in a dispatch module that runs the check, and every ChannelProvider.send in the contact effects adapter.");
  });
});

describe("checkDispatchReach reads both paths in one walk", () => {
  it("names each send with the rule its path holds", () => {
    const files = new Map([["capabilities/notify.ts", "export const f = (ports, channel, e) => { ports.effects.send(e); channel.send(e); };"]]);
    const verdict = checkDispatchReach({ files, effects: [], channels: [], prefix: "apps/desk/src/" });
    expect(verdict.findings.map((finding) => finding.rules)).toEqual([["DATA-14"], ["CNT-06"]]);
  });
});
