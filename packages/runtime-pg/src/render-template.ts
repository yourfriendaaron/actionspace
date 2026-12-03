/**
 * The one renderer of the migration templates (`DATA-04`). A template names
 * each parameter as `__NAME__`; every name must have a value and every value
 * must be named, so a template and its renderer cannot drift apart unseen.
 */
import { readFileSync } from "node:fs";

const PLACEHOLDER = /__([A-Z_]+)__/g;
const BLOCK = /^-- block:([a-z-]+)\n([\s\S]*?)^-- end:\1\n/gm;

/**
 * `file` with each `__NAME__` replaced by `values[NAME]`. `label` names the
 * template in an error. A template with `-- block:<name>` sections keeps the
 * one named by `keep` (its markers dropped) and removes the others, before
 * parameters are checked.
 */
export function renderTemplate(file: string, values: Readonly<Record<string, string>>, label: string, keep?: string): string {
  let template = readFileSync(file, "utf8");
  if (keep !== undefined) {
    template = template.replace(BLOCK, (_match, name: string, body: string) => (name === keep ? body : ""));
  }
  const used = new Set<string>();
  const sql = template.replace(PLACEHOLDER, (_match, name: string) => {
    const value = values[name];
    if (value === undefined) {
      throw new Error(`runtime-pg: the ${label} migration template names an unknown parameter "${name}".`);
    }
    used.add(name);
    return value;
  });
  const unused = Object.keys(values).filter((name) => !used.has(name));
  if (unused.length > 0) {
    throw new Error(`runtime-pg: the ${label} migration template does not use the parameter "${unused[0]}".`);
  }
  return sql;
}
