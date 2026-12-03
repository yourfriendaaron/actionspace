#!/usr/bin/env node
// node scripts/suppressions.mjs [<file>]: the gate's review of the secret
// scan's suppressions (`WF-18`). Every allowlist block in .gitleaks.toml (or
// the file named), `[allowlist]`, `[[allowlists]]` or `[[rules.allowlists]]`,
// carries `review-by: YYYY-MM-DD` in its one-line `description`; a block with
// no such date, or one whose date is before today, is printed with its line
// and the run exits 1, so every reason expires and is looked at again. Only
// the block's own description dates it. An allowlist written as an inline
// table (`allowlist = {…}`, `allowlists = [{…}]`, or the same under `rules.`)
// is refused: it is written as a dated block instead. A repository with no
// .gitleaks.toml has no suppression, and the run passes and says so.
//
// Exit 0 when every block is dated and current, 1 when one is not, 2 on a
// usage error. `pnpm run lint` runs it.

import { existsSync, readFileSync } from "node:fs";

const args = process.argv.slice(2);
if (args.length > 1) {
  process.stderr.write("usage: node scripts/suppressions.mjs [<file>]\n");
  process.exit(2);
}
const file = args[0] ?? ".gitleaks.toml";
if (!existsSync(file)) {
  process.stdout.write(`suppressions: no ${file}, so no suppression to review\n`);
  process.exit(0);
}

/** Every finding, `line <n>: <what>`, for the TOML text, in line order. */
function review(text, today) {
  const findings = [];
  let start = 0;
  let date = "";
  let extend = false;
  const flush = () => {
    if (start === 0) return;
    if (date === "") findings.push(`line ${String(start)}: allowlist block has no review-by date`);
    else if (date < today) findings.push(`line ${String(start)}: allowlist block expired on ${date}`);
    start = 0;
    date = "";
  };
  for (const [index, raw] of text.split("\n").entries()) {
    const line = raw.replace(/^[ \t]+/, "");
    // TOML spells one key with or without quotes and with spaces around a dot
    // or inside a header, and gitleaks reads them all as the same allowlist.
    const key = line.replace(/[ \t\r"']/g, "");
    if (/^(?:rules\.)?allowlists?=(?:\{|\[(?:\{|#|$))/.test(key)) {
      findings.push(`line ${String(index + 1)}: allowlist is written inline; write it as a dated block`);
      continue;
    }
    if (line.startsWith("[")) {
      flush();
      extend = /^\[extend\]/.test(key);
      if (/^\[\[?(?:rules\.)?allowlists?\]?\]/.test(key)) start = index + 1;
      continue;
    }
    // An extended config's allowlists are read by gitleaks and never by this
    // review, so the scan's config extends only gitleaks' own defaults.
    // TOML also spells the table as a dotted key or an inline table.
    const extendKey = extend ? /=/.test(key) && !/^useDefault=/.test(key) : /^extend(?:\.|=)/.test(key) && !/^extend\.useDefault=/.test(key);
    if (extendKey) {
      findings.push(`line ${String(index + 1)}: [extend] may only set useDefault; a suppression lives in this file, dated`);
      continue;
    }
    if (start !== 0 && date === "" && /^description[ \t]*=/.test(line)) {
      const match = /review-by:[ \t]*(\d{4}-\d{2}-\d{2})/.exec(line);
      if (match) date = match[1];
    }
  }
  flush();
  return findings;
}

const findings = review(readFileSync(file, "utf8"), new Date().toLocaleDateString("sv-SE"));
if (findings.length > 0) {
  process.stderr.write(`${findings.join("\n")}\nRe-test the reason, then delete the block or set a new review-by date.\n`);
  process.exit(1);
}
