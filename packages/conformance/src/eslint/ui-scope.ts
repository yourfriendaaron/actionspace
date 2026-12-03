/**
 * Where the browser-code rules read: an app's `ui/` layer and the design
 * system's own `src/`, whose components every app renders; tests aside. A
 * rule's `ui` option replaces that scope. Its `exempt` option names the
 * sanctioned component the rule's pattern lives in (the zone formatter for
 * `no-zoneless-time-format`, the live client for `no-effect-fetch`) and
 * replaces the rule's default list, as an option array replaces rather than
 * merges.
 */

import type { JSONSchema4 } from "@typescript-eslint/utils/json-schema";
import { type LayoutContext, classifyFile, located, matchesFile } from "./layout.js";

export const DESIGN_SYSTEM_SOURCE = "**/design-system/src/**";

/** The read path (`DSN-18`, `DSN-20`): the live client and the poll. */
export const READ_PATHS: readonly string[] = ["**/design-system/src/live/**", "**/design-system/src/poll.ts"];

export interface UiOptions {
  ui?: string[];
  exempt?: string[];
}

export const UI_OPTION_PROPERTIES: Record<string, JSONSchema4> = {
  ui: { type: "array", items: { type: "string" } },
  exempt: { type: "array", items: { type: "string" } },
};

/** Whether the linted file is browser code the rule reads: in scope, no test, and outside the rule's sanctioned paths. */
export function inUi(context: LayoutContext, options: UiOptions, sanctioned: readonly string[]): boolean {
  const here = classifyFile(context);
  if (here.isTest) return false;
  const byLayout = here.layer === "ui" || matchesFile(context, [DESIGN_SYSTEM_SOURCE]);
  return located(context, options.ui, byLayout) && !matchesFile(context, options.exempt ?? sanctioned);
}
