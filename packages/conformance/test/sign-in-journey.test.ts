/**
 * `checkSignInJourney` (`IDN-09` 9b, the check `sign-in-journey`) on
 * fixtures and through `checkRepository` on an app, and the template it
 * names.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { checkRepository, checkSignInJourney, repositoryTree } from "../src/index.js";

const KIT = 'import { createWebSession } from "@yourfriendaaron/capability/web-session";\n';
const JOURNEY = 'import { expectSignInJourney } from "@yourfriendaaron/capability/testing";\nit("passes", async () => {\n  await expectSignInJourney(target); // https://app.test\n});\n';

describe("checkSignInJourney", () => {
  it("fails an app with a web surface and no journey test", () => {
    const verdict = checkSignInJourney({ app: "desk", files: [{ path: "src/surfaces/web.ts", text: KIT }] });
    expect(verdict.ok).toBe(false);
    expect(verdict.findings.map((f) => f.where)).toEqual(["apps/desk/test/sign-in-journey.test.ts"]);
    expect(verdict.findings[0]?.message).toContain("templates/sign-in-journey.test.ts");
    expect(verdict.findings[0]?.message).toContain("IDN-09b (");
  });

  it("passes the same app with the journey test", () => {
    expect(
      checkSignInJourney({
        app: "desk",
        files: [
          { path: "src/surfaces/web.ts", text: KIT },
          { path: "test/sign-in-journey.test.ts", text: JOURNEY },
        ],
      }),
    ).toEqual({ ok: true, findings: [], report: "sign-in-journey: ok" });
  });

  it.each([
    ["the kit", KIT],
    ["hono/cookie", 'import { setCookie } from "hono/cookie";\n'],
    ["a hand-written Set-Cookie header", 'c.header("Set-Cookie", line, { append: true });\n'],
    ["a Set-Cookie header in a template literal", "headers.append(`set-cookie`, line);\n"],
    ["a Set-Cookie header followed by its value in a template literal", "headers.append(`Set-Cookie: ${pair}`);\n"],
  ])("reads %s in src as a web surface", (_, text) => {
    expect(checkSignInJourney({ app: "desk", files: [{ path: "src/session.ts", text }] }).ok).toBe(false);
  });

  const IMPORT = 'import { expectSignInJourney } from "@yourfriendaaron/capability/testing";\n';
  it.each([
    ["a todo", "it.todo('sign-in');\n", "never awaits expectSignInJourney"],
    ["the call named only in a line comment", `${IMPORT}it("passes", async () => {\n  // await expectSignInJourney(target);\n});\n`, "never awaits expectSignInJourney"],
    ["the call named only in a block comment", `${IMPORT}/* await expectSignInJourney(target); */\n`, "never awaits expectSignInJourney"],
    ["a report never asserted", 'import { signInJourney } from "@yourfriendaaron/capability/testing";\nit("runs", async () => {\n  await signInJourney(target);\n});\n', "never awaits expectSignInJourney"],
    ["a call never awaited", `${IMPORT}it("passes", () => {\n  void expectSignInJourney(target);\n});\n`, "never awaits expectSignInJourney"],
    ["a local function of the same name", 'const expectSignInJourney = async () => undefined;\nit("passes", async () => {\n  await expectSignInJourney();\n});\n', "never awaits expectSignInJourney"],
    ["the call named only inside a string", `${IMPORT}const note = "await expectSignInJourney(target);";\n`, "never awaits expectSignInJourney"],
    ["the call named only after a regex literal holding a quote", `${IMPORT}const quotes = /["']/;\nconst note = "await expectSignInJourney(target);";\n`, "never awaits expectSignInJourney"],
    ["it.skip", `${IMPORT}it.skip("passes", async () => {\n  await expectSignInJourney(target);\n});\n`, ".skip"],
    ["describe.skipIf", `${IMPORT}describe.skipIf(true)("web", () => {\n  it("passes", async () => {\n    await expectSignInJourney(target);\n  });\n});\n`, ".skip"],
    ["it.only", `${IMPORT}it.only("passes", async () => {\n  await expectSignInJourney(target);\n});\n`, ".only"],
    ["xit", `${IMPORT}xit("passes", async () => {\n  await expectSignInJourney(target);\n});\n`, "xit"],
    ["a skip: option", `${IMPORT}it("passes", { skip: true }, async () => {\n  await expectSignInJourney(target);\n});\n`, "skip: option"],
  ])("fails a journey test with %s", (_, text, says) => {
    const verdict = checkSignInJourney({ app: "desk", files: [{ path: "src/surfaces/web.ts", text: KIT }, { path: "test/sign-in-journey.test.ts", text }] });
    expect(verdict.findings.map((f) => f.message)).toEqual([expect.stringContaining(says)]);
  });

  it("owes nothing for an app with no web surface, a cookie named only in a test, or the kernel", () => {
    expect(checkSignInJourney({ app: "worker", files: [{ path: "src/jobs/sync.ts", text: "export const sync = () => 1;\n" }] }).ok).toBe(true);
    expect(checkSignInJourney({ app: "worker", files: [{ path: "src/session.test.ts", text: KIT }, { path: "test/web.ts", text: KIT }] }).ok).toBe(true);
    expect(checkSignInJourney({ app: "kernel", files: [{ path: "src/surfaces/protocol.ts", text: 'import { setCookie } from "hono/cookie";\n' }] }).ok).toBe(true);
  });
});

describe("checkRepository runs it on every app", () => {
  it("reports an app with a web surface and no journey test, and passes one that has it", async () => {
    const tree = repositoryTree({
      "apps/desk/capability-snapshot.json": "[]\n",
      "apps/desk/surface-matrix.json": "{}\n",
      "apps/desk/src/surfaces/web.ts": KIT,
      "apps/ledger/capability-snapshot.json": "[]\n",
      "apps/ledger/surface-matrix.json": "{}\n",
      "apps/ledger/src/surfaces/web.ts": KIT,
      "apps/ledger/test/sign-in-journey.test.ts": JOURNEY,
    });
    const verdict = await checkRepository(tree, { today: "2026-11-06" });
    const found = verdict.findings.filter((finding) => finding.check === "checkSignInJourney");
    expect(found.map((finding) => [finding.app, finding.rules, finding.message.split(":")[0]])).toEqual([
      ["desk", ["IDN-09b"], "apps/desk/test/sign-in-journey.test.ts"],
    ]);
  });
});

describe("templates/sign-in-journey.test.ts", () => {
  it("is a journey test the check accepts", () => {
    const template = readFileSync(fileURLToPath(new URL("../../../templates/sign-in-journey.test.ts", import.meta.url)), "utf8");
    expect(checkSignInJourney({ app: "desk", files: [{ path: "src/surfaces/web.ts", text: KIT }, { path: "test/sign-in-journey.test.ts", text: template }] }).ok).toBe(true);
  });
});
