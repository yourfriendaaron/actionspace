/**
 * The text a check message cites a rule by: its ID and the path of its
 * contract in an adopting tree. `rule-cites.generated.ts` is derived from the
 * contracts by `pnpm run routing`.
 */

import { CONTRACTS_PATH, RULE_CITES } from "./rule-cites.generated.js";

/** `<ID> (<path>)` for a rule ID; throws on an unknown one. */
export function cite(id: string): string {
  if (!Object.hasOwn(RULE_CITES, id)) throw new Error(`cite: no rule ${id} in the contracts`);
  return RULE_CITES[id] as string;
}

/** The adopter path of a contracts-relative file such as `contracts/guides/enforcement.md`. */
export function docPath(file: string): string {
  return `${CONTRACTS_PATH}${file}`;
}
