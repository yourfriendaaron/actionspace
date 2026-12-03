/**
 * What the connector and structure lints read: a file inside an app that is
 * not a test (`classify`). Code under `packages/`, the library's examples
 * included, is outside them, and so is every test tree, where a fixture may
 * plant a violation.
 */

import type { JSONSchema4 } from "@typescript-eslint/utils/json-schema";
import { type LayoutContext, classifyFile, matchesFile } from "./layout.js";
import { globToRegExp } from "./paths.js";

export function isAppCode(context: LayoutContext): boolean {
  const here = classifyFile(context);
  return here.app !== undefined && !here.isTest;
}

/** A package specifier matched whole or as any subpath of a glob (`stripe`, `stripe/billing`); a relative file (`./lib/stripe`) matches none. */
export function namesPackage(globs: readonly string[], source: string): boolean {
  return globs.some((glob) => globToRegExp(glob).test(source) || globToRegExp(`${glob}/**`).test(source));
}

/**
 * An allowlist entry: where, what, and why. One with no reason, or whose
 * `file` or `call` is a bare wildcard, allows nothing and is reported.
 */
export interface AllowEntry {
  file: string;
  call: string;
  reason: string;
}

export const ALLOW_SCHEMA: JSONSchema4 = {
  type: "array",
  items: {
    type: "object",
    properties: { file: { type: "string" }, call: { type: "string" }, reason: { type: "string" } },
    required: ["file", "call"],
    additionalProperties: false,
  },
};

const BARE_WILDCARD = /^[*/\s]*$/;

/** What is wrong with an entry, or `undefined` for one that may allow. */
export function allowFault(entry: AllowEntry): string | undefined {
  if (BARE_WILDCARD.test(entry.file) || BARE_WILDCARD.test(entry.call)) return "names everything";
  if (typeof entry.reason !== "string" || !/[\p{L}\p{N}]/u.test(entry.reason)) return "gives no reason";
  return undefined;
}

/** The linted file's entries: those at fault, and whether a sound one names `call`, exactly or as a glob. */
export function allowFor(
  entries: readonly AllowEntry[],
  context: LayoutContext,
): { faulty: { entry: AllowEntry; fault: string }[]; allowed: (...calls: (string | undefined)[]) => boolean } {
  const mine = entries.filter((entry) => BARE_WILDCARD.test(entry.file) || matchesFile(context, [entry.file]));
  const sound = mine.filter((entry) => allowFault(entry) === undefined);
  return {
    faulty: mine.flatMap((entry) => {
      const fault = allowFault(entry);
      return fault === undefined ? [] : [{ entry, fault }];
    }),
    allowed: (...calls) =>
      calls.some(
        (call) => call !== undefined && sound.some((entry) => entry.call === call || globToRegExp(entry.call).test(call)),
      ),
  };
}
