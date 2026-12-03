/**
 * `checkSignInJourney` (`IDN-09` 9b, the check `sign-in-journey`): every app
 * with a web surface has `test/sign-in-journey.test.ts`, copied from
 * `templates/sign-in-journey.test.ts`, which awaits `expectSignInJourney` of
 * `@yourfriendaaron/capability/testing` against the app's own composition.
 * `expectSignInJourney` throws listing every failed case, so a test that
 * runs the call fails when the journey does.
 *
 * An app has a web surface when a file of its `src/`, tests aside, imports
 * `@yourfriendaaron/capability/web-session`, imports `hono/cookie`, or names
 * a `Set-Cookie` header in a string or template literal of any quote: a
 * browser session, the kit's or one built by hand, which the journey then
 * holds to the kit's behaviour. `apps/kernel` signs people in at the
 * identity provider itself and is not read.
 *
 * The journey test is read with its comments stripped and the interiors of
 * its strings and template literals blanked, quotes kept: an import source
 * is read before the blanking, so `IMPORTED` still sees what the file
 * imports. It must import `expectSignInJourney` from
 * `@yourfriendaaron/capability/testing` and `await` it, and it may skip
 * nothing: no `.skip`, `.skipIf`, `.runIf`, `.todo`, `.only` or `.fails`
 * modifier, no `xit`, `xtest` or `xdescribe`, and no `skip:` option.
 *
 * What it misses:
 * - a `Set-Cookie` name built from pieces (`"Set-" + "Cookie"`, a template
 *   with an interpolation inside the name), a cookie written through a
 *   helper the app imports from another package, and a cookie the browser
 *   code writes itself (`document.cookie`);
 * - a call that never runs: inside a branch never taken, after an early
 *   `return`, in a `try` whose `catch` swallows the failure, or in a test
 *   file the runner's `include` leaves out;
 * - a skip the file does not spell: a vitest config that excludes the file,
 *   `vi.mock` replacing `@yourfriendaaron/capability/testing`, a test
 *   context's `skip()` reached through another name;
 * - a target that is not the app's real composition, which only review
 *   tells;
 * - a regular expression literal holding `//` or `/*`, which the comment
 *   stripping reads as a comment, and one holding a quote, which the
 *   string blanking reads as a string to its line's end;
 * - the kernel exemption is the directory name alone (`apps/kernel`): the
 *   check reads no layout, so a kernel app the layout names otherwise is
 *   read like any other app.
 */

import type { Check } from "./check.js";
import { cite } from "./cite.js";
import { filesUnder, isTestPath } from "./repository-tree.js";

export interface SignInJourneyFile {
  /** The path relative to the app. */
  path: string;
  text: string;
}

export interface SignInJourneyInput {
  /** The app's directory name under `apps/`. */
  app: string;
  files: readonly SignInJourneyFile[];
}

export interface SignInJourneyFinding {
  rules: string[];
  where: string;
  message: string;
}

export interface SignInJourneyVerdict {
  ok: boolean;
  findings: SignInJourneyFinding[];
  report: string;
}

export const SIGN_IN_JOURNEY_TEST = "test/sign-in-journey.test.ts";

const SOURCE = /^src\/.*\.[cm]?[jt]sx?$/;
const WEB_SURFACE: readonly { pattern: RegExp; what: string }[] = [
  { pattern: /["'`]@yourfriendaaron\/capability\/web-session["'`]/, what: "imports @yourfriendaaron/capability/web-session" },
  { pattern: /["'`]hono\/cookie["'`]/, what: "imports hono/cookie" },
  { pattern: /["'`]set-cookie(?![\w-])/i, what: "names a Set-Cookie header" },
];
const IMPORTED = /\bimport\s*(?:type\s+)?\{[^}]*\bexpectSignInJourney\b[^}]*\}\s*from\s*["'`]@yourfriendaaron\/capability\/testing["'`]/;
const AWAITED = /\bawait\s+expectSignInJourney\s*\(/;
const SKIPS: readonly { pattern: RegExp; what: string }[] = [
  { pattern: /\.\s*(?:skip|skipIf|runIf|todo|only|fails)\b/, what: "a .skip, .skipIf, .runIf, .todo, .only or .fails modifier" },
  { pattern: /\bx(?:it|test|describe)\s*\(/, what: "an xit, xtest or xdescribe" },
  { pattern: /\bskip\s*:/, what: "a skip: option" },
];

/**
 * The text with its line and block comments removed; strings and template
 * literals are kept whole, so an import statement's source is still read.
 * Shared with `page-checks.ts`, which matches its patterns on code alone.
 */
export function stripComments(text: string): string {
  let out = "";
  let quote: string | undefined;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] ?? "";
    if (quote !== undefined) {
      out += ch;
      if (ch === "\\") {
        out += text[i + 1] ?? "";
        i += 1;
      } else if (ch === quote) {
        quote = undefined;
      }
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      const end = text.indexOf("\n", i);
      if (end < 0) break;
      i = end - 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      if (end < 0) break;
      out += " ";
      i = end + 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    out += ch;
  }
  return out;
}

/**
 * The comment-stripped text with the interiors of its strings and template
 * literals blanked, the quotes kept (the approach `bypass.ts` `views()`
 * takes): no literal's contents satisfy a code pattern. A string that never
 * closes ends at its line's end, so a quote inside a regular expression
 * literal desynchronises the scan for one line only.
 */
function blankStrings(code: string): string {
  const out = code.split("");
  let quote: string | undefined;
  for (let i = 0; i < code.length; i += 1) {
    const ch = code[i] ?? "";
    if (quote === undefined) {
      if (ch === '"' || ch === "'" || ch === "`") quote = ch;
      continue;
    }
    if (ch === "\\") {
      out[i] = " ";
      if (i + 1 < code.length) out[i + 1] = " ";
      i += 1;
      continue;
    }
    if (ch === quote || (ch === "\n" && quote !== "`")) {
      quote = undefined;
      continue;
    }
    if (ch !== "\n") out[i] = " ";
  }
  return out.join("");
}

/** The first source file that gives the app a web surface, and what it does. */
function webSurface(files: readonly SignInJourneyFile[]): { path: string; what: string } | undefined {
  for (const { path, text } of files) {
    if (!SOURCE.test(path) || isTestPath(path)) continue;
    const hit = WEB_SURFACE.find(({ pattern }) => pattern.test(text));
    if (hit !== undefined) return { path, what: hit.what };
  }
  return undefined;
}

/** What keeps the journey test from failing when the journey does, or none. */
function journeyGap(text: string): string | undefined {
  const code = stripComments(text);
  // An import source is itself a string, so `IMPORTED` reads the view that keeps string interiors.
  if (!IMPORTED.test(code) || !AWAITED.test(blankStrings(code))) {
    return "never awaits expectSignInJourney from @yourfriendaaron/capability/testing outside a comment, so a failed journey fails no test";
  }
  const skip = SKIPS.find(({ pattern }) => pattern.test(blankStrings(code)));
  if (skip !== undefined) return `holds ${skip.what}, so the journey may never run`;
  return undefined;
}

/** An app with a web surface runs the sign-in journey (`IDN-09` 9b). */
export function checkSignInJourney(input: SignInJourneyInput): SignInJourneyVerdict {
  const findings: SignInJourneyFinding[] = [];
  const surface = input.app === "kernel" ? undefined : webSurface(input.files);
  if (surface !== undefined) {
    const where = `apps/${input.app}/${SIGN_IN_JOURNEY_TEST}`;
    const journey = input.files.find(({ path }) => path === SIGN_IN_JOURNEY_TEST);
    const gap = journey === undefined ? undefined : journeyGap(journey.text);
    if (journey === undefined) {
      findings.push({
        rules: ["IDN-09b"],
        where,
        message: `apps/${input.app}/${surface.path} ${surface.what}, so the app has a browser session, and it has no ${SIGN_IN_JOURNEY_TEST}; nothing proves a person stays signed in through refresh and page loads. Copy templates/sign-in-journey.test.ts there and point it at the app's composition (${cite("IDN-09b")}).`,
      });
    } else if (gap !== undefined) {
      findings.push({
        rules: ["IDN-09b"],
        where,
        message: `${SIGN_IN_JOURNEY_TEST} ${gap}; copy templates/sign-in-journey.test.ts over it (${cite("IDN-09b")}).`,
      });
    }
  }
  const ok = findings.length === 0;
  return { ok, findings, report: ok ? "sign-in-journey: ok" : ["sign-in-journey:", ...findings.map((f) => `  ${f.where}: ${f.message}`)].join("\n") };
}

export const signInJourneyCheck: Check = {
  name: "checkSignInJourney",
  enforces: ["IDN-09b"],
  description:
    "The check sign-in-journey: every app with a web surface (its src, tests aside, imports @yourfriendaaron/capability/web-session or hono/cookie, or names a Set-Cookie header in any quote; apps/kernel aside) has test/sign-in-journey.test.ts awaiting expectSignInJourney outside a comment and skipping nothing, which holds its browser session to the kit's eleven journey cases (packages/conformance/test/sign-in-journey.test.ts, packages/capability/test/sign-in-journey.test.ts).",
  run: (app) => {
    const files = [...filesUnder(app.tree, app.path)].map(([path, text]) => ({ path, text }));
    return checkSignInJourney({ app: app.name, files }).findings.map(({ rules, where, message }) => ({ rules, where, message: `${where}: ${message}` }));
  },
};
