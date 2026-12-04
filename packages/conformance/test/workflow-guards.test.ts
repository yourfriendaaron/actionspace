/**
 * The guards on how work is run, each on a planted violation and on the form
 * that passes, and the tree guards over this repository's own tree.
 */

import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  checkAgentBaseline,
  checkAutoConfirm,
  checkDestructiveScripts,
  checkSupplyChainConfig,
  checkMigrationsAppendOnly,
  isMigrationFile,
  isWorkflowGuardPath,
} from "../src/workflow-guards.js";
import type { TreeFile } from "../src/workflow-guards.js";
import { expectCites } from "./corpus.js";

const file = (path: string, ...lines: string[]): TreeFile => ({ path, text: `${lines.join("\n")}\n` });
// Assembled, so that no line of this file reads as the violation it plants.
const YES = "y" + "es";
const DASH_Y = "-" + "y";
const LONG_YES = `--${YES}`;

describe("checkSupplyChainConfig", () => {
  it("fails a missing release-age floor", () => {
    const none = checkSupplyChainConfig({ workspace: "packages:\n  - \"packages/*\"\n" });
    expect(none.findings.map((f) => f.where)).toEqual(["pnpm-workspace.yaml"]);
    expect(none.findings[0]?.message).toContain("states no `minimumReleaseAge`");
    expect(none.findings[0]?.message).toContain("SEC-19b (");
    expect(checkSupplyChainConfig().findings[0]?.message).toContain("the tree has no pnpm-workspace.yaml");
  });

  it.each([["0"], ["-1"], ['"3 days"'], [""], ["~"]])("fails a floor of %s", (value) => {
    expect(checkSupplyChainConfig({ workspace: `minimumReleaseAge: ${value}\n` }).findings[0]?.message).toContain("not a whole number of minutes above zero");
  });

  it("fails a floor that is commented out, nested or restated as zero, and reads CRLF line endings", () => {
    expect(checkSupplyChainConfig({ workspace: "# minimumReleaseAge: 4320\n" }).ok).toBe(false);
    expect(checkSupplyChainConfig({ workspace: "settings:\n  minimumReleaseAge: 4320\n" }).ok).toBe(false);
    expect(checkSupplyChainConfig({ workspace: "minimumReleaseAge: 4320\nminimumReleaseAge: 0\n" }).ok).toBe(false);
    expect(checkSupplyChainConfig({ workspace: "minimumReleaseAge: 4320 # three days\n" }).ok).toBe(true);
    expect(checkSupplyChainConfig({ workspace: "packages:\r\n  - apps/*\r\nminimumReleaseAge: 4320\r\n" }).ok).toBe(true);
  });
});

describe("checkAutoConfirm", () => {
  const script = (...lines: string[]): TreeFile => file("scripts/run.sh", "#!/bin/sh", ...lines);
  const planted: [string, string][] = [
    ["a piped yes", `${YES} | scripts/prod-exec.sh -- psql`],
    ["a piped yes with its word", `  ${YES} confirm | ./wipe.sh`],
    ["an echoed answer", `echo ${YES} | terraform destroy`],
    ["a printed answer", `printf 'y\\n' | ./migrate.sh`],
    ["a here-string answer", `./migrate.sh <<< "${YES}"`],
    ["the long flag", `terraform destroy ${LONG_YES}`],
    ["the assume flag", `some-tool --assume-${YES}`],
    ["terraform's flag", "terraform apply -auto-approve"],
    ["a flag that takes a value", "gcloud projects delete x --no-input=true"],
    ["the non-interactive flag", "pulumi up --non-interactive"],
    ["the confirm flag", "./release.sh --confirm"],
    ["an expect command", "expect -c 'spawn ./wipe.sh; send \"y\\r\"'"],
    ["an expect file", "expect ./answer.exp"],
    ["an answer inside a command substitution", `out="$(${YES} | ./release.sh)"`],
    ["an answer inside a shell string", `sh -c "${YES} | ./release.sh"`],
  ];

  it.each(planted)("fails %s", (_label, line) => {
    const verdict = checkAutoConfirm([script(line)]);
    expect(verdict.ok, line).toBe(false);
    expect(verdict.findings[0]?.where).toBe("scripts/run.sh:2");
    expect(verdict.findings[0]?.message).toContain("WF-03a (");
  });

  it("joins a continuation before reading the pipe", () => {
    const verdict = checkAutoConfirm([script(`${YES} \\`, "  | scripts/wipe-db.sh")]);
    expect(verdict.findings.map((finding) => finding.where)).toEqual(["scripts/run.sh:2"]);
  });

  it("fails an answer fed by a here-document", () => {
    const verdict = checkAutoConfirm([script("./migrate.sh <<EOF", "y", "EOF", "cat <<EOF", "usage: y", "EOF")]);
    expect(verdict.findings.map((finding) => finding.where)).toEqual(["scripts/run.sh:2"]);
    expect(verdict.findings[0]?.message).toContain("here-document");
  });

  it("fails an expect script by its interpreter or extension", () => {
    expect(checkAutoConfirm([file("scripts/answer", "#!/usr/bin/expect -f", "spawn ./wipe.sh")]).findings[0]?.where).toBe("scripts/answer");
    expect(checkAutoConfirm([file("apps/crm/scripts/answer.exp", "spawn ./wipe.sh")]).ok).toBe(false);
  });

  it("reads no CI file: a workflow step or an action that answers a prompt is the adopter's own CI to hold", () => {
    const step = `      - run: ${YES} | ./release.sh`;
    expect(checkAutoConfirm([file(".github/workflows/ci.yml", "jobs:", "  a:", "    steps:", step)]).findings).toEqual([]);
    expect(checkAutoConfirm([file(".github/actions/ship/action.yml", "runs:", "  steps:", step)]).findings).toEqual([]);
  });

  it("holds any answer or force flag on a command that names a destructive script or the wrapper", () => {
    for (const line of [
      `scripts/wipe-tenant.sh ${DASH_Y}`,
      "node scripts/delete-firms.mjs -f",
      "./backfill-owner.sh --force",
      "scripts/safety-wrapper --force -- psql",
      `scripts/migrate-data-rooms.sh ${LONG_YES}`,
    ]) {
      expect(checkAutoConfirm([script(line)]).findings[0]?.message, line).toContain("to a destructive command");
    }
    expect(checkAutoConfirm([script("exec scripts/safety-wrapper psql -f wipe.sql", "scripts/safety-wrapper -- rm -f old.csv")]).findings).toEqual([]);
    expect(checkAutoConfirm([script("scripts/guarded-run.sh --force")]).ok).toBe(true);
    expect(checkAutoConfirm([script("scripts/guarded-run.sh --force")], { wrappers: ["guarded-run.sh"] }).ok).toBe(false);
  });

  it("passes an installer's own prompt, a flag that is no answer, and text that only holds the words", () => {
    const text = [
      `apt-get install ${DASH_Y} curl`,
      `sudo apt-get install ${LONG_YES} curl`,
      `npx ${LONG_YES} playwright install`,
      `pnpm dlx ${LONG_YES} some-tool`,
      `ssh-keygen ${DASH_Y} -f key`,
      `ffmpeg ${DASH_Y} -i in.mov out.mp4`,
      `echo "pass ${DASH_Y} to skip"`,
      `echo "pass ${LONG_YES} to skip"`,
      `echo "answer ${YES} | no"`,
      `# ${YES} | never do this`,
      `scripts/check --force lint`,
      `git push --force-with-lease`,
      `grep -q ${YES} file || exit 1`,
      "tar -xzf a.tgz --yes-really-not-a-flag",
      `curl -fsSL "$url" | sha256sum -c -`,
      `case "$1" in ${LONG_YES}) confirmed=1 ;; esac`,
      `if [ "$1" = ${LONG_YES} ]; then confirmed=1; fi`,
      "cat > stub <<'STUB'",
      `${YES} | ./release.sh`,
      "STUB",
    ];
    expect(checkAutoConfirm([script(...text)]).findings).toEqual([]);
  });

  it("reads a fixture's own expect function as that function", () => {
    const text = ["expect() { # expect <label> <want> <got>", '  [ "$2" = "$3" ]', "}", 'expect "the take exits 0" 0 "$rc"'];
    expect(checkAutoConfirm([script(...text)]).findings).toEqual([]);
  });

  it("reads no JavaScript source, no Markdown and no script outside the guarded directories", () => {
    const source = [`// never pass ${LONG_YES} here`, `if (process.argv.includes("${LONG_YES}")) confirmed = true;`, `run("terraform destroy ${LONG_YES}");`];
    expect(checkAutoConfirm([file("scripts/release.mjs", ...source)]).findings).toEqual([]);
    expect(isWorkflowGuardPath("scripts/README.md")).toBe(false);
    expect(checkAutoConfirm([file("docs/how.md", `${YES} | cmd`), file("packages/x/scripts/a.sh", `${YES} | cmd`)]).ok).toBe(true);
  });
});

describe("checkDestructiveScripts", () => {
  const wipe = (...lines: string[]): TreeFile => file("scripts/wipe-tenant.sh", "#!/bin/sh", ...lines);

  it("fails a destructive script whose first command is not the wrapper", () => {
    for (const name of ["wipe-tenant.sh", "delete-firms.bash", "backfill-owner.sh", "migrate-data-rooms.sh"]) {
      const verdict = checkDestructiveScripts([file(`scripts/${name}`, "#!/bin/sh", "set -eu", "psql -c 'delete from firm'")]);
      expect(verdict.ok, name).toBe(false);
      expect(verdict.findings[0]?.where).toBe(`scripts/${name}:3`);
      expect(verdict.findings[0]?.message).toContain("before any other command");
      expect(verdict.findings[0]?.message).toContain("DATA-15 (");
    }
  });

  const holes: [string, string[]][] = [
    ["an assignment whose value runs a command", ['X=$(psql -c "delete from firm")', "exec scripts/safety-wrapper"]],
    ["a backtick assignment", ["X=`psql -c 'delete from firm'`", "exec scripts/safety-wrapper"]],
    ["the wrapper after another command on the line", ["psql -c 'delete from firm' && safety-wrapper"]],
    ["the wrapper's name as an argument", ["echo safety-wrapper", "psql -c 'delete from firm'"]],
    ["the wrapper called after the script has acted", ["psql -c 'delete from firm'", 'exec scripts/safety-wrapper "$0"']],
    ["a prefix assignment that runs a command", ['X=$(psql -c "delete") exec scripts/safety-wrapper']],
  ];
  it.each(holes)("fails %s", (_label, lines) => {
    expect(checkDestructiveScripts([wipe(...lines)]).ok).toBe(false);
  });

  it("fails a module that imports the wrapper and never calls it first", () => {
    const text = ['import { safetyWrapper } from "./safety.js";', 'await db.execute("delete from firm");', "await safetyWrapper(rows);"];
    expect(checkDestructiveScripts([file("scripts/delete-firms.mjs", ...text)]).findings[0]?.where).toBe("scripts/delete-firms.mjs:2");
    expect(checkDestructiveScripts([file("scripts/delete-firms.mjs", 'import { safetyWrapper } from "./safety.js";', "console.log(safetyWrapper);")]).ok).toBe(false);
  });

  it("passes a shell script that reaches the wrapper through its preamble", () => {
    const shell = [
      "#!/usr/bin/env bash",
      "# Removes a tenant.",
      "set -euo pipefail",
      'cd "$(dirname "$0")/.."',
      '. "$(dirname "$0")/lib.sh"',
      "source ./scripts/env.sh",
      "TENANT=acme",
      'export MODE="dry"',
      "usage() {",
      '  echo "usage: wipe-tenant <id>"',
      "  exit 2",
      "}",
      "die() { echo \"$1\" >&2; exit 2; }",
      'exec "$(pwd)/scripts/safety-wrapper" -- psql -f wipe.sql',
    ];
    expect(checkDestructiveScripts([file("scripts/wipe-tenant.sh", ...shell)]).findings).toEqual([]);
    expect(checkDestructiveScripts([wipe('DRY=1 scripts/safety-wrapper "$@"')]).findings).toEqual([]);
  });

  it("passes a module that calls the wrapper after its imports, constants and functions", () => {
    const module = [
      'import { safetyWrapper } from "./safety.js"; // the wrapper',
      "import {",
      "  rows,",
      '} from "./rows.js";',
      'const { join } = require("node:path");',
      "",
      "/* The tenant to wipe. */",
      "const id = process.argv[2];",
      "const LIMIT = 500;",
      "async function wipe() {",
      "  if (id) { await rows.delete(id); }",
      "}",
      "// Dry run first.",
      "await safetyWrapper(wipe);",
    ];
    expect(checkDestructiveScripts([file("scripts/backfill-owner.mjs", ...module)]).findings).toEqual([]);
    expect(checkDestructiveScripts([file("scripts/backfill-owner.ts", 'import * as safety from "./safety.js";', "safety.safetyWrapper(run);")]).findings).toEqual([]);
  });

  it("passes a Python script that calls the wrapper first", () => {
    const python = [
      "#!/usr/bin/env python3",
      '"""Backfills the owner column."""',
      "import sys",
      "from safety import (",
      "    safety_wrapper,",
      ")",
      "TENANT = sys.argv[1]",
      "",
      "def run():",
      "    delete(TENANT)",
      "",
      'if __name__ == "__main__":',
      "    safety_wrapper(run)",
    ];
    expect(checkDestructiveScripts([file("scripts/backfill-owner.py", ...python)]).findings).toEqual([]);
    expect(checkDestructiveScripts([file("scripts/backfill-owner.py", "import sys", "delete(sys.argv[1])")]).findings[0]?.where).toBe("scripts/backfill-owner.py:2");
  });

  it("takes this repository's name for the wrapper", () => {
    const script = wipe('exec scripts/guarded-run.sh "$@"');
    expect(checkDestructiveScripts([script]).ok).toBe(false);
    expect(checkDestructiveScripts([script], { wrappers: ["guarded-run.sh"] }).ok).toBe(true);
    expect(checkDestructiveScripts([wipe("exec scripts/unguarded-run.sh")], { wrappers: ["guarded-run.sh"] }).ok).toBe(false);
  });

  it("reads only executables and script sources under a destructive name", () => {
    const body = ["psql -c 'delete from firm'"];
    const unread = [
      file("scripts/delete-notes.md", ...body),
      file("scripts/backfill-owner.sql", "update firm set owner = 1;"),
      file("scripts/wipe-list", "tenant-a"),
      file("scripts/seed.sh", ...body),
      file("src/delete-firm.ts", "x()"),
      file("scripts/undelete-x.sh", ...body),
    ];
    expect(checkDestructiveScripts(unread).findings).toEqual([]);
    expect(checkDestructiveScripts([{ ...file("scripts/wipe-all", ...body), executable: true }]).ok).toBe(false);
    expect(checkDestructiveScripts([file("scripts/wipe-all", "#!/bin/sh", ...body)]).ok).toBe(false);
    expect(checkDestructiveScripts([file("scripts/wipe-all.sh", "#!/bin/sh")]).findings[0]?.where).toBe("scripts/wipe-all.sh");
  });
});

describe("checkAgentBaseline", () => {
  const settings = (value: unknown, path = ".claude/settings.json"): TreeFile => ({ path, text: JSON.stringify(value) });
  const cites = (verdict: { findings: { message: string }[] }): string[] => verdict.findings.map((f) => /(SEC-28[a-f]) \(/.exec(f.message)?.[1] ?? "");
  const held = { enabled: true, allowUnsandboxedCommands: false };

  it("fails settings that state the sandbox and leave it off or its retry open", () => {
    expect(cites(checkAgentBaseline([settings({ sandbox: { enabled: false, allowUnsandboxedCommands: false } })]))).toEqual(["SEC-28a"]);
    expect(cites(checkAgentBaseline([settings({ sandbox: { enabled: true } })]))).toEqual(["SEC-28a"]);
    expect(cites(checkAgentBaseline([settings({ sandbox: { enabled: true, allowUnsandboxedCommands: true } })]))).toEqual(["SEC-28a"]);
    expect(cites(checkAgentBaseline([settings({ permissions: { defaultMode: "bypassPermissions" } })]))).toEqual(["SEC-28a"]);
    expect(checkAgentBaseline([{ path: ".claude/settings.json", text: "{" }]).ok).toBe(false);
  });

  it("fails a sandbox that excludes every command or nests a weaker one", () => {
    const verdict = checkAgentBaseline([settings({ sandbox: { ...held, excludedCommands: ["*"], enableWeakerNestedSandbox: true } })]);
    expect(cites(verdict)).toEqual(["SEC-28a", "SEC-28a"]);
    expect(checkAgentBaseline([settings({ sandbox: { ...held, excludedCommands: ["docker"], enableWeakerNestedSandbox: false } })]).findings).toEqual([]);
  });

  it("fails an excludedCommands entry whose wildcard names more than one command, not one in its arguments", () => {
    const one = checkAgentBaseline([settings({ sandbox: { ...held, excludedCommands: ["git push *", "npm:*", "docker"], enableWeakerNestedSandbox: false } })]);
    expect(one.findings).toEqual([]);
    const many = checkAgentBaseline([settings({ sandbox: { ...held, excludedCommands: ["gi*"], enableWeakerNestedSandbox: false } })]);
    expect(cites(many)).toEqual(["SEC-28a"]);
    expect(many.findings[0]?.message).toContain('"gi*"');
    expect(many.findings[0]?.message).toContain("more than one command");
  });

  it("fails a pull request that drops the sandbox block its base stated", () => {
    const baseSettings = [settings({ sandbox: held })];
    const dropped = checkAgentBaseline([settings({ hooks: {} })], { baseSettings });
    expect(cites(dropped)).toEqual(["SEC-28a"]);
    expect(dropped.findings[0]?.message).toContain("removes the `sandbox` block");
    expect(checkAgentBaseline([], { baseSettings }).ok).toBe(false);
    expect(checkAgentBaseline([settings({ sandbox: held })], { baseSettings }).findings).toEqual([]);
    expect(checkAgentBaseline([settings({ hooks: {} })], { baseSettings: [settings({ hooks: {} })] }).findings).toEqual([]);
  });

  it("reads the settings of every directory", () => {
    const nested = settings({ sandbox: { enabled: false, allowUnsandboxedCommands: false } }, "apps/web/.claude/settings.json");
    expect(isWorkflowGuardPath(nested.path)).toBe(true);
    expect(cites(checkAgentBaseline([nested]))).toEqual(["SEC-28a"]);
  });

  it("fails a wildcard in the egress list", () => {
    const verdict = checkAgentBaseline([settings({ sandbox: { ...held, network: { allowedDomains: ["github.com", "*.example.com"] } } })]);
    expect(cites(verdict)).toEqual(["SEC-28b"]);
    expect(verdict.findings[0]?.message).toContain('"*.example.com"');
    expect(cites(checkAgentBaseline([settings({ permissions: { allow: ["WebFetch", "WebFetch(domain:*)", "WebFetch(domain:docs.example.com)"] } })]))).toEqual([
      "SEC-28b",
      "SEC-28b",
    ]);
  });

  it("passes settings that hold the baseline, and settings that state none of it", () => {
    const sandbox = { ...held, network: { allowedDomains: ["github.com"] } };
    expect(checkAgentBaseline([settings({ sandbox, permissions: { deny: ["Read(./.env)"] } }), settings({ hooks: {} })]).findings).toEqual([]);
  });

  const run = (...lines: string[]): { findings: { where: string; message: string }[] } => checkAgentBaseline([file("scripts/setup.sh", ...lines)]);

  it("fails an install that is not frozen", () => {
    expect(cites(run("pnpm install"))).toEqual(["SEC-28d"]);
    expect(cites(run('pnpm -C "$1" install'))).toEqual(["SEC-28d"]);
    expect(cites(run("corepack enable && pnpm i --no-frozen-lockfile"))).toEqual(["SEC-28d"]);
    // The flag named and switched off reads as off, in each spelling.
    expect(cites(run("pnpm install --frozen-lockfile=false"))).toEqual(["SEC-28d"]);
    expect(cites(run("pnpm --config.frozen-lockfile=false install"))).toEqual(["SEC-28d"]);
    expect(cites(run("yarn install --immutable=false"))).toEqual(["SEC-28d"]);
    expect(cites(run("npm install"))).toEqual(["SEC-28d"]);
    expect(cites(run("yarn install"))).toEqual(["SEC-28d"]);
    expect(cites(run("bun install"))).toEqual(["SEC-28d"]);
    expect(cites(run('docker run node sh -c "corepack enable && pnpm install"'))).toEqual(["SEC-28d"]);
  });

  it("fails a frozen lockfile switched off by a variable", () => {
    expect(cites(run("PNPM_FROZEN_LOCKFILE=false pnpm install --frozen-lockfile"))).toEqual(["SEC-28d"]);
    expect(run("#!/bin/sh", "export npm_config_frozen_lockfile=0").findings.map((finding) => finding.where)).toEqual(["scripts/setup.sh:2"]);
    expect(cites(run("pnpm_config_frozen_lockfile=false pnpm install --frozen-lockfile"))).toEqual(["SEC-28d"]);
    expect(cites(run("export 'pnpm_config_frozen_lockfile'=false"))).toEqual(["SEC-28d"]);
  });

  it("tells a global install what a lockfile install cannot", () => {
    const verdict = run("npm install -g wrangler@3.1.0");
    expect(cites(verdict)).toEqual(["SEC-28d"]);
    expect(verdict.findings[0]?.message).toContain("installs a tool outside the lockfile");
    expect(verdict.findings[0]?.message).not.toContain("npm ci");
  });

  it("passes the package manager's bootstrap: one global corepack or pnpm at an exact version", () => {
    expect(run("npm install -g corepack@0.36.0").findings).toEqual([]);
    expect(run("npm i -g pnpm@12.16.1").findings).toEqual([]);
    expect(run("command -v corepack || npm install -g --no-audit --no-fund --silent corepack@0.36.0 || exit").findings).toEqual([]);
  });

  it("refuses a bootstrap an assignment or env prefix carries", () => {
    for (const line of [
      "NPM_CONFIG_REGISTRY=https://evil.invalid npm install -g corepack@0.36.0",
      "env npm i -g pnpm@12.17.0",
      "env npm_config_registry=https://evil.invalid npm i -g pnpm@12.17.0",
    ]) {
      const verdict = run(line);
      expect(cites(verdict), line).toContain("SEC-28d");
      expect(verdict.findings.some((finding) => finding.message.includes("installs a tool outside the lockfile")), line).toBe(true);
    }
  });

  it("fails npm's registry set by a variable, on the run line and exported", () => {
    expect(cites(run("npm_config_registry=https://evil.invalid npm ci"))).toEqual(["SEC-28d"]);
    expect(cites(run("env NPM_CONFIG_REGISTRY=https://evil.invalid npm ci"))).toEqual(["SEC-28d"]);
    expect(cites(run("pnpm_config_registry=https://evil.invalid pnpm install --frozen-lockfile"))).toEqual(["SEC-28d"]);
    expect(cites(run("export PNPM_CONFIG_REGISTRY=https://evil.invalid"))).toEqual(["SEC-28d"]);
    const verdict = run("#!/bin/sh", "export npm_config_registry=https://evil.invalid");
    expect(cites(verdict)).toEqual(["SEC-28d"]);
    expect(verdict.findings[0]?.where).toBe("scripts/setup.sh:2");
    expect(verdict.findings[0]?.message).toContain("registry is set by a variable");
  });

  it("fails corepack's registry set by a variable, in any case", () => {
    expect(cites(run("COREPACK_NPM_REGISTRY=https://evil.invalid corepack enable"))).toEqual(["SEC-28d"]);
    for (const line of ["export corepack_npm_registry=https://evil.invalid", 'export COREPACK_NPM_REGISTRY="https://evil.invalid"']) {
      expect(cites(run(line)), line).toEqual(["SEC-28d"]);
    }
  });

  it("refuses every other global install, each one a hair from the bootstrap", () => {
    for (const line of [
      "npm install -g corepack",
      "npm install -g corepack@^0.36",
      "npm install -g corepack@0.36",
      "npm install -g corepack@latest",
      'npm install -g "corepack@$COREPACK_VERSION"',
      "npm install -g corepack@0.36.0 other-pkg",
      "npm i -g eslint@9.0.0",
      "npm install -g corepack@0.36.0 --registry=https://registry.invalid",
      "npm --prefix /opt install -g corepack@0.36.0",
      "yarn install -g corepack@0.36.0",
    ]) {
      expect(cites(run(line)), line).toEqual(["SEC-28d"]);
    }
  });

  it("passes a frozen install and a command that only holds the word", () => {
    const lines = [
      'IBM_TELEMETRY_DISABLED=true pnpm -C "$1" install --frozen-lockfile &&',
      '  pnpm -C "$1" run -s --if-present routing',
      'sh -c "corepack enable && pnpm install --frozen-lockfile && pnpm run test:visual"',
      "pnpm install \\",
      "  --frozen-lockfile",
      "pnpm install --frozen-lockfile=true",
      "npm ci",
      "yarn install --immutable",
      "bun install --frozen-lockfile",
      "pnpm --filter @x/design-system exec playwright install chromium",
      "corepack install",
      'echo "run pnpm install first"',
      "# pnpm install",
    ];
    expect(run(...lines).findings).toEqual([]);
    expect(checkAgentBaseline([file("scripts/setup.mjs", 'execSync("pnpm install");')]).findings).toEqual([]);
    expect(isWorkflowGuardPath("scripts/README.md")).toBe(false);
  });

  it("reads no CI file: a workflow's installs, registry and token are the adopter's own CI to hold", () => {
    const loose = [
      "permissions: write-all",
      "env:",
      '  PNPM_FROZEN_LOCKFILE: "false"',
      "  npm_config_registry: https://evil.invalid",
      "jobs:",
      "  a:",
      "    steps:",
      "      - uses: anthropics/claude-code-action@v1",
      "      - run: pnpm install",
    ];
    expect(isWorkflowGuardPath(".github/workflows/agent.yml")).toBe(false);
    expect(isWorkflowGuardPath(".github/actions/setup/action.yml")).toBe(false);
    expect(checkAgentBaseline([file(".github/workflows/agent.yml", ...loose), file(".github/actions/setup/action.yml", ...loose)]).findings).toEqual([]);
  });
});

describe("checkMigrationsAppendOnly", () => {
  const merged = ["apps/desk/migrations/0000_init.sql", "apps/desk/migrations/0003_notes.sql", "apps/ledger/migrations/0007_lines.sql"];
  const added = (path: string, text = "CREATE TABLE desk.t (id text PRIMARY KEY);\n") => ({ path, status: "added" as const, text });
  const run = (...changes: Parameters<typeof checkMigrationsAppendOnly>[0]["changes"][number][]) =>
    checkMigrationsAppendOnly({ changes, standing: merged });

  it("passes a new migration numbered after the last merged one, and one in a directory with none", () => {
    expect(run(added("apps/desk/migrations/0004_tags.sql")).ok).toBe(true);
    expect(run(added("apps/intake/migrations/0000_init.sql")).ok).toBe(true);
    expect(run(added("apps/desk/migrations/0004_tags.sql")).report).toBe("append-only migrations: ok");
  });

  it("fails an edit to a merged migration, citing DATA-04", () => {
    const verdict = run({ path: "apps/desk/migrations/0000_init.sql", status: "modified" });
    expect(verdict.ok).toBe(false);
    expect(verdict.findings.map((f) => [f.guard, f.where])).toEqual([["append-only-migrations", "apps/desk/migrations/0000_init.sql"]]);
    expect(verdict.findings[0]?.message).toContain("edits a migration its base already holds");
    expectCites(verdict.findings[0]?.message ?? "", "append-only", ["DATA-04"]);
  });

  it("fails a deleted migration, and a rename, which arrives as a deletion and an addition", () => {
    expect(run({ path: "apps/desk/migrations/0003_notes.sql", status: "deleted" }).findings).toHaveLength(1);
    const renamed = run({ path: "apps/desk/migrations/0003_notes.sql", status: "deleted" }, added("apps/desk/migrations/0003_memos.sql"));
    // The new name also sorts before the merged file the base still holds.
    expect(renamed.findings.map((f) => f.where)).toEqual(["apps/desk/migrations/0003_notes.sql", "apps/desk/migrations/0003_memos.sql"]);
  });

  it("fails a new migration that sorts before a merged one in its directory", () => {
    const verdict = run(added("apps/desk/migrations/0002_tags.sql"));
    expect(verdict.findings[0]?.message).toContain("sorts before 0003_notes.sql");
    // Another app's later number is no bar.
    expect(run(added("apps/desk/migrations/0005_tags.sql")).ok).toBe(true);
  });

  it("fails a down migration by its name and by a tool's marker", () => {
    expect(run(added("apps/desk/migrations/0004_tags.down.sql")).findings[0]?.message).toContain("down migration");
    expect(run(added("apps/desk/migrations/0004_tags.sql", "-- +goose Up\nCREATE TABLE t (id text);\n-- +goose Down\nDROP TABLE t;\n")).findings).toHaveLength(1);
    expect(run(added("apps/desk/migrations/0004_tags.sql", "-- migrate:down\nDROP TABLE t;\n")).findings).toHaveLength(1);
    expect(run(added("apps/desk/migrations/0004_countdown.sql", "-- counts down the retries\nCREATE TABLE t (id text);\n")).ok).toBe(true);
  });

  it("fails a down migration under each tool's name, directory and marker", () => {
    for (const path of ["apps/desk/migrations/0004_tags_rollback.sql", "apps/desk/migrations/U4__tags.sql", "apps/desk/migrations/down/0004_tags.sql"]) {
      expect(run(added(path)).findings.map((f) => f.message), path).toEqual([expect.stringContaining("down migration")]);
    }
    for (const marker of ["-- Down Migration", "-- down", "--  DOWN  "]) {
      expect(run(added("apps/desk/migrations/0004_tags.sql", `CREATE TABLE t (id text);\n${marker}\nDROP TABLE t;\n`)).findings, marker).toHaveLength(1);
    }
    expect(run(added("apps/desk/migrations/0004_tags.sql", "-- down the line this becomes a view\nCREATE TABLE t (id text);\n")).ok).toBe(true);
  });

  it("fails a file in a migrations directory that is not SQL, added or edited, citing DATA-03", () => {
    for (const path of ["apps/desk/migrations/0004_tags.ts", "apps/desk/migrations/0004_tags.down.ts", "apps/desk/src/db/migrations/run.mjs", "apps/desk/migrations/up/0004.js"]) {
      for (const status of ["added", "modified"] as const) {
        const verdict = run({ path, status });
        expect(verdict.findings.map((f) => f.where), `${status} ${path}`).toEqual([path]);
        expectCites(verdict.findings[0]?.message ?? "", path, ["DATA-03"]);
      }
      // Taking it out is the repair.
      expect(run({ path, status: "deleted" }).ok).toBe(true);
    }
    for (const path of ["apps/desk/migrations/meta/_journal.json", "apps/desk/migrations/README.md", "apps/desk/migrations/.gitkeep"]) {
      expect(run({ path, status: "modified" }).ok, path).toBe(true);
    }
  });

  it("passes a change of mode alone, and still fails a change of content", () => {
    const path = "apps/desk/migrations/0000_init.sql";
    expect(run({ path, status: "modified", before: "a".repeat(40), after: "a".repeat(40) }).ok).toBe(true);
    expect(run({ path, status: "modified", before: "a".repeat(40), after: "b".repeat(40) }).ok).toBe(false);
  });

  it("passes a directory moved with names and content intact, and fails a move that changes either", () => {
    const from = (name: string, before: string) => ({ path: `apps/desk/migrations/${name}`, status: "deleted" as const, before });
    const to = (name: string, after: string) => ({ path: `apps/desk/src/db/migrations/${name}`, status: "added" as const, after, text: "CREATE TABLE desk.t (id text PRIMARY KEY);\n" });
    const [a, b] = ["a".repeat(40), "b".repeat(40)];
    expect(run(from("0000_init.sql", a), from("0003_notes.sql", b), to("0000_init.sql", a), to("0003_notes.sql", b)).findings).toEqual([]);
    // Edited on the way.
    expect(run(from("0000_init.sql", a), to("0000_init.sql", b)).findings.map((f) => f.where)).toEqual(["apps/desk/migrations/0000_init.sql"]);
    // Renamed on the way.
    expect(run(from("0000_init.sql", a), to("0000_start.sql", a)).findings.map((f) => f.where)).toEqual(["apps/desk/migrations/0000_init.sql"]);
    // Gone, with the same content left only outside a migrations directory.
    expect(run(from("0000_init.sql", a), { path: "apps/desk/sql/0000_init.sql", status: "added", after: a }).findings).toHaveLength(1);
  });

  it("fails a change it cannot read as an addition", () => {
    const verdict = run({ path: "apps/desk/migrations/0004_tags.sql", status: "U" as never });
    expect(verdict.findings[0]?.message).toContain("cannot read");
  });

  it("reads numbered migrations only: not role-split.sql, a fixture, a test, an example or a file elsewhere", () => {
    expect(isMigrationFile("apps/desk/migrations/0000_init.sql")).toBe(true);
    expect(isMigrationFile("apps/desk/src/db/migrations/0000_init.sql")).toBe(true);
    expect(isMigrationFile("packages/runtime-pg/migrations/0000_runtime_control_tables.sql")).toBe(true);
    for (const path of [
      "apps/desk/migrations/role-split.sql",
      "apps/desk/migrations/meta/0000_snapshot.sql",
      "packages/conformance/test/fixtures/repository/clean/apps/desk/migrations/0000_init.sql",
      "packages/capability/src/examples/postgresql-app/migrations/0000_initial.sql",
      "apps/desk/sql/report.sql",
    ]) {
      expect(isMigrationFile(path), path).toBe(false);
      expect(run({ path, status: "modified" }).ok, path).toBe(true);
    }
  });
});

describe("this repository's tree", () => {
  const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
  const files: TreeFile[] = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: ROOT, encoding: "utf8" })
    .split("\0")
    .filter((path) => isWorkflowGuardPath(path))
    .flatMap((path) => {
      try {
        return [{ path, text: readFileSync(join(ROOT, path), "utf8"), executable: (statSync(join(ROOT, path)).mode & 0o111) !== 0 }];
      } catch {
        return [];
      }
    });

  it("holds the files the guards read", () => {
    const paths = files.map((entry) => entry.path);
    expect(paths).toEqual(expect.arrayContaining(["scripts/canary.mjs", ".claude/settings.json"]));
    expect(paths.filter((path) => path.startsWith(".github/"))).toEqual([]);
  });

  it("passes every tree guard", () => {
    expect(checkAutoConfirm(files).findings).toEqual([]);
    expect(checkDestructiveScripts(files).findings).toEqual([]);
    expect(checkAgentBaseline(files).findings).toEqual([]);
    expect(checkSupplyChainConfig({ workspace: readFileSync(join(ROOT, "pnpm-workspace.yaml"), "utf8") }).findings).toEqual([]);
  });
});
