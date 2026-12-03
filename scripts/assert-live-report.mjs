#!/usr/bin/env node
// Guard for `pnpm run test:live`: a live tier can go green having run nothing.
// Refuses a Vitest JSON report unless every test passed and every file named by
// --require / --require-list / --require-glob ran. Exit: 0 ok, 1 refusal, 2
// usage error.

import { globSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const PROGRAM = "assert-live-report";

const USAGE = `${PROGRAM}: refuse a Vitest JSON report unless every required live test ran and passed.

usage:
  ${PROGRAM} <report.json> [--min-tests N] [--require <path>]... [--require-list <file>]... [--require-glob <pattern>]...

Refused: the run did not report success, zero tests or fewer than --min-tests,
a file with no tests, a test whose status is not "passed", a malformed or
inconsistent counter, or a file named by --require, listed in a --require-list
file or matched by --require-glob missing from the run. A list file holds one
path per line; blank lines and lines starting with # are skipped, and a list
that names no path, or cannot be read, is refused. Globs expand from the
working directory; globs that together match no file are refused.
`;

function fail(message) {
  process.stderr.write(`${PROGRAM}: ${message}\n`);
  process.exit(1);
}

function usage(message) {
  if (message !== undefined) process.stderr.write(`${PROGRAM}: ${message}\n`);
  process.stderr.write(USAGE);
  process.exit(2);
}

/**
 * `name` is absolute (Vitest's JSON reporter); `required` is normally
 * repo-relative, resolved from the working directory. No suffix matching: a
 * similarly-named path is not the file that ran.
 */
function covers(name, required) {
  return name === required || name === resolve(required);
}

function cmdAssertReport(args) {
  const positional = [];
  const required = [];
  const globs = [];
  let minTests = 1;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--require") {
      const value = args[++i];
      if (value === undefined) usage("--require needs a path");
      required.push(value);
    } else if (arg === "--require-list") {
      const value = args[++i];
      if (value === undefined) usage("--require-list needs a file");
      let lines;
      try {
        lines = readFileSync(value, "utf8").split("\n").map((line) => line.trim());
      } catch (error) {
        fail(`--require-list '${value}' cannot be read (${error.message}); an inventory that cannot be read cannot prove a live test ran.`);
      }
      const listed = lines.filter((line) => line !== "" && !line.startsWith("#"));
      if (listed.length === 0) fail(`--require-list '${value}' names no file; an empty inventory cannot prove a live test ran.`);
      required.push(...listed);
    } else if (arg === "--require-glob") {
      const value = args[++i];
      if (value === undefined) usage("--require-glob needs a pattern");
      globs.push(value);
    } else if (arg === "--min-tests") {
      const value = args[++i];
      if (value === undefined) usage("--min-tests needs a count");
      minTests = Number(value);
      if (!Number.isInteger(minTests) || minTests < 1) usage(`--min-tests '${value}' is not a positive integer`);
    } else if (arg.startsWith("-")) {
      usage(`unknown option '${arg}'`);
    } else {
      positional.push(arg);
    }
  }
  if (positional.length !== 1) usage("needs exactly one report path");
  const matched = globs.flatMap((pattern) => globSync(pattern));
  // An empty inventory would make the guard vacuous.
  if (globs.length > 0 && matched.length === 0) {
    fail(`--require-glob ${globs.map((g) => `'${g}'`).join(", ")} matched no file; an empty inventory cannot prove a live test ran.`);
  }
  required.push(...matched);
  const reportPath = positional[0];

  let report;
  try {
    report = JSON.parse(readFileSync(reportPath, "utf8"));
  } catch (error) {
    fail(`the report at '${reportPath}' is missing or not readable JSON (${error.message}); a run whose result cannot be read is not a pass.`);
  }
  if (report === null || typeof report !== "object" || Array.isArray(report)) {
    fail(`the report at '${reportPath}' is not a Vitest JSON report object.`);
  }

  const problems = [];
  // A present but malformed counter is a refusal, not a skipped check.
  const counters = ["numTotalTests", "numPassedTests", "numFailedTests", "numPendingTests", "numTodoTests"];
  const counts = {};
  for (const key of counters) {
    if (!Object.hasOwn(report, key)) continue;
    const value = report[key];
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
      problems.push(`the report's ${key} is not a non-negative integer (${JSON.stringify(value)})`);
      continue;
    }
    counts[key] = value;
  }
  const total = counts.numTotalTests;
  const failed = counts.numFailedTests;
  const pending = counts.numPendingTests;
  const todo = counts.numTodoTests;

  if (report.success !== true) problems.push("the run did not report success");
  if (total === undefined) problems.push("the report carries no numTotalTests");
  else if (total < minTests) problems.push(`the run reported ${total} test(s), fewer than the required ${minTests}`);
  if (failed !== undefined && failed > 0) problems.push(`${failed} test(s) failed`);
  // Backstops only: the per-test status check below is what sees `it.skip` and
  // `it.todo`, which the counters may omit.
  if (pending !== undefined && pending > 0) problems.push(`${pending} test(s) were skipped or pending`);
  if (todo !== undefined && todo > 0) problems.push(`${todo} test(s) are marked todo`);
  // When all present, the counters must add up.
  if (
    total !== undefined &&
    counts.numPassedTests !== undefined &&
    failed !== undefined &&
    pending !== undefined &&
    todo !== undefined
  ) {
    const sum = counts.numPassedTests + failed + pending + todo;
    if (sum !== total) {
      problems.push(
        `the report's counters do not add up: ${counts.numPassedTests} passed + ${failed} failed + ${pending} skipped/pending + ${todo} todo is ${sum}, not numTotalTests ${total}`,
      );
    }
  }

  const results = Array.isArray(report.testResults) ? report.testResults : undefined;
  if (results === undefined) problems.push("the report carries no testResults array");
  else {
    if (results.length === 0) problems.push("the report lists no test files");
    const names = [];
    let listed = 0;
    for (const entry of results) {
      const name = entry !== null && typeof entry === "object" ? entry.name : undefined;
      const assertions = entry !== null && typeof entry === "object" ? entry.assertionResults : undefined;
      const count = Array.isArray(assertions) ? assertions.length : 0;
      listed += count;
      if (typeof name === "string") names.push(name);
      if (count === 0) {
        problems.push(`${typeof name === "string" ? name : "a test file"} reported zero tests`);
        continue;
      }
      // Any status other than "passed", including missing or unknown, is refused.
      const notPassed = assertions.filter(
        (a) => !(a !== null && typeof a === "object" && a.status === "passed"),
      );
      if (notPassed.length > 0) {
        const statuses = [
          ...new Set(
            notPassed.map((a) =>
              a !== null && typeof a === "object" && typeof a.status === "string" && a.status.length > 0
                ? a.status
                : "missing/unknown",
            ),
          ),
        ];
        problems.push(
          `${typeof name === "string" ? name : "a test file"} reported ${notPassed.length} test(s) that did not pass (${statuses.join(", ")})`,
        );
      }
    }
    if (total !== undefined && listed !== total) {
      problems.push(`the report's numTotalTests (${total}) does not match the ${listed} test(s) its testResults list`);
    }
    for (const requiredPath of required) {
      if (!names.some((name) => covers(name, requiredPath))) {
        problems.push(`required live test file '${requiredPath}' is not in the report`);
      }
    }
  }

  if (problems.length > 0) {
    process.stderr.write(`${PROGRAM}: refusing the live test run at '${reportPath}':\n`);
    for (const problem of problems) process.stderr.write(`  - ${problem}\n`);
    process.stderr.write(
      "A required live test that did not run is not a pass; fix the server, the configuration, or the test, and rerun.\n",
    );
    process.exit(1);
  }
  process.stdout.write(
    `${PROGRAM}: ok - ${total} test(s) in ${results.length} file(s) ran and passed; none skipped, none pending, none todo, none failed.\n`,
  );
}

const args = process.argv.slice(2);
if (args.length === 0 || args[0] === "--help" || args[0] === "-h") usage();
cmdAssertReport(args);
