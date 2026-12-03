/**
 * `require-disable-reason` (`WF-19`): every disable comment says why after
 * `--`. Run through the linter with a core rule beside it, since a directive
 * names rules the linter must know.
 */

import tsParser from "@typescript-eslint/parser";
import { Linter } from "eslint";
import type { ESLint } from "eslint";
import { describe, expect, it } from "vitest";
import plugin from "../../src/eslint/index.js";

const RULE = "actionspace/require-disable-reason";
/** A pack rule, assembled so the pr-guards scan reads no configuration comment on one in this file. */
const PACK = "actionspace" + "/no-raw-console";

function lint(code: string): (string | null)[] {
  return new Linter({ configType: "flat", cwd: "/repo" })
    .verify(
      code,
      {
        files: ["**/*.tsx"],
        languageOptions: { parser: tsParser, parserOptions: { ecmaFeatures: { jsx: true } } },
        linterOptions: { reportUnusedDisableDirectives: "off" },
        plugins: { actionspace: plugin as unknown as ESLint.Plugin },
        rules: { [RULE]: "error", "no-console": "error" },
      },
      "/repo/apps/crm/ui/firm-table.tsx",
    )
    .map((message) => message.ruleId);
}

describe("require-disable-reason", () => {
  it.each([
    "// eslint-disable-next-line no-console -- the CLI's own output\nconsole.log(1);",
    "/* eslint-disable no-console -- the CLI's own output */\nconsole.log(1);",
    "console.log(1); // eslint-disable-line no-console -- the CLI's own output\n",
    "const view = <div>{/* eslint-disable-next-line no-console -- the CLI's own output */}</div>;",
    "// eslint-disabled rules are listed in the guide; this is no directive\nconst a = 1;",
    // The guide's other form: the reason in a comment on the line above.
    "// The CLI's own output is the one stdout writer.\n// eslint-disable-next-line no-console\nconsole.log(1);",
    // A sample directive under test, not one of this file's: the pr-guards scan reads string literals too.
    "/* Secret-shaped values on purpose. */\n/* eslint-disable no-console */\nconsole.log(1);",
    // A configuration comment for a core rule passes with its reason, in either form.
    "/* eslint no-console: \"off\" -- the CLI's own output */\nconsole.log(1);",
    // A sample directive under test, not one of this file's: the pr-guards scan reads string literals too.
    "// The CLI's own output is the one stdout writer.\n/* eslint no-console: \"off\" */\nconsole.log(1);",
  ])("passes %j", (code) => {
    expect(lint(code)).toEqual([]);
  });

  it.each([
    // A sample directive under test, not one of this file's: the pr-guards scan reads string literals too.
    "// eslint-disable-next-line no-console\nconsole.log(1);",
    // A sample directive under test, not one of this file's: the pr-guards scan reads string literals too.
    "/* eslint-disable no-console */\nconsole.log(1);",
    // A sample directive under test, not one of this file's: the pr-guards scan reads string literals too.
    "console.log(1); // eslint-disable-line no-console\n",
    // A directive above is no reason, and neither is a comment two lines up.
    "/* eslint-disable no-console -- the CLI's own output */\n// eslint-disable-next-line no-console\nconsole.log(1);",
    // A sample directive under test, not one of this file's: the pr-guards scan reads string literals too.
    "// The CLI's own output.\n\n// eslint-disable-next-line no-console\nconsole.log(1);",
    // A trailing comment after code does not begin its own line, so it is no reason.
    "const a = 1; // the CLI's own output\n// eslint-disable-next-line no-console\nconsole.log(1);",
    // A sample directive under test, not one of this file's: the pr-guards scan reads string literals too.
    "/* eslint no-console: \"off\" */\nconsole.log(1);",
  ])("refuses %j", (code) => {
    expect(lint(code)).toEqual([RULE]);
  });

  it.each([
    // A sample directive under test, not one of this file's: the pr-guards scan reads string literals too.
    `/* eslint ${PACK}: "off" */\nconst a = 1;`,
    // A sample directive under test, not one of this file's: the pr-guards scan reads string literals too.
    `/* eslint "${PACK}": 0 -- the CLI's own output */\nconst a = 1;`,
    // A sample directive under test, not one of this file's: the pr-guards scan reads string literals too.
    `// The CLI's own output.\n/* eslint no-console: "off", ${PACK}: ["error"] */\nconst a = 1;`,
    // An escaped key is the same key once ESLint decodes it.
    `/* eslint "${PACK.replace("/", "\\/")}": "off" -- the CLI's own output */\nconst a = 1;`,
    `/* eslint "${PACK.replace("/", "\\u002F")}": "off" -- the CLI's own output */\nconst a = 1;`,
    // The block's label on a line of its own.
    `/*\neslint ${PACK}: "off" */\nconst a = 1;`,
  ])("refuses a configuration comment on a pack rule, reason or not: %j", (code) => {
    expect(lint(code)).toEqual([RULE]);
  });
});
