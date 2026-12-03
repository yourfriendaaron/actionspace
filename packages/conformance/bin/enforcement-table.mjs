#!/usr/bin/env node
// enforcement-table: writes the pack's enforcement table, rendered from the
// built rule metadata (../src/enforcement-table.ts), to the path given.
//
//   enforcement-table <path>
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const [path, ...rest] = process.argv.slice(2);
if (!path || rest.length > 0) {
  process.stderr.write("usage: enforcement-table <path>\n");
  process.exit(2);
}

let table;
try {
  const { renderEnforcementTable } = await import("../dist/enforcement-table.js");
  const { rules } = await import("../dist/eslint/index.js");
  table = renderEnforcementTable(rules);
} catch (err) {
  process.stderr.write(`enforcement-table: ${err.code === "ERR_MODULE_NOT_FOUND" ? "the conformance package is not built" : err.message}\n`);
  process.exit(2);
}
mkdirSync(dirname(path), { recursive: true });
writeFileSync(path, table);
