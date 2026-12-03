/**
 * `docs` is a row of the generated enforcement table (`../enforcement-table.ts`).
 * The URL is a repo path, not a forge link (`ARCH-19`).
 */

import { ESLintUtils } from "@typescript-eslint/utils";
import { docPath } from "../cite.js";

export interface ConformanceDocs {
  description: string;
  /** The rule IDs this holds (or a root file name). */
  enforces: readonly string[];
}

export const createRule = ESLintUtils.RuleCreator<ConformanceDocs>(
  () => `${docPath("contracts/guides/enforcement.md")}#lint-rule-catalog`,
);
