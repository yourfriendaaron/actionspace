/**
 * Two checks of an app's browser pages, read from its files as text.
 *
 * `checkViewportMeta` (`DSN-21`, the check `viewport-meta`): every viewport
 * meta tag carries `interactive-widget=resizes-content`, so an on-screen
 * keyboard resizes the page instead of covering the field being typed in,
 * and every page shell (a file that writes both `<html` and `<head`: an
 * `index.html`, a server-rendered page, a page built as a string) carries
 * one. A tag whose `content` is an expression (`content={VIEWPORT}`) passes
 * where the file holds the value elsewhere.
 *
 * `checkPageSpecAxe` (`DSN-23`, the check `page-spec-axe`): every Playwright
 * page spec, a `*.spec.*` file that navigates (`.goto(`), calls
 * `expectNoAxeViolations` of `@yourfriendaaron/design-system/layout`, which
 * runs axe at WCAG 2.1 AA in every theme. A spec that owes no axe pass (a
 * soak of a page another spec checks) is named in `notOwed` with its reason;
 * an entry with no reason, or naming no page spec, is refused. Both matches
 * run on the spec with its comments stripped (`sign-in-journey.ts`'s
 * stripper), so a call named only in a comment counts for neither.
 *
 * Not read: a meta tag built at run time from pieces, a page shell whose
 * `<html` is assembled, a spec that navigates through a helper and never
 * calls `.goto(` itself, whether the axe call covers each state of the page,
 * and code after a regular-expression literal holding `//`, `/*` or a quote,
 * which the stripper reads as a comment or a string.
 */

import type { AppView, Check } from "./check.js";
import { cite } from "./cite.js";
import { filesUnder, isTestPath } from "./repository-tree.js";
import { stripComments } from "./sign-in-journey.js";

export interface PageFile {
  /** The path the finding names. */
  path: string;
  text: string;
}

export interface PageFinding {
  rules: string[];
  /** `path:line`, or the path where the finding is the whole file. */
  where: string;
  message: string;
}

export interface PageVerdict {
  ok: boolean;
  findings: PageFinding[];
  report: string;
}

export const RESIZES_CONTENT = "interactive-widget=resizes-content";

const PAGE_TEXT = /\.(?:html?|[cm]?[jt]sx?)$/;
const VIEWPORT_META = /<meta\b[^>]*?\bname\s*=\s*\\?["']viewport\\?["'][^>]*>/gi;
const PAGE_SPEC = /\.spec\.[cm]?[jt]sx?$/;

function verdict(name: string, findings: PageFinding[]): PageVerdict {
  const ok = findings.length === 0;
  return { ok, findings, report: ok ? `${name}: ok` : [`${name}:`, ...findings.map((f) => `  ${f.where}: ${f.message}`)].join("\n") };
}

const lineAt = (text: string, index: number): number => text.slice(0, index).split("\n").length;

/** Every viewport meta resizes the content for an on-screen keyboard, and every page shell carries one (`DSN-21`). */
export function checkViewportMeta(files: readonly PageFile[]): PageVerdict {
  const findings: PageFinding[] = [];
  for (const { path, text } of files) {
    if (!PAGE_TEXT.test(path)) continue;
    const metas = [...text.matchAll(VIEWPORT_META)];
    for (const meta of metas) {
      const tag = meta[0];
      if (tag.includes(RESIZES_CONTENT) || (/\bcontent\s*=\s*\{/.test(tag) && text.includes(RESIZES_CONTENT))) continue;
      findings.push({
        rules: ["DSN-21"],
        where: `${path}:${lineAt(text, meta.index ?? 0)}`,
        message: `the viewport meta does not carry ${RESIZES_CONTENT}, so an on-screen keyboard covers the field being typed in instead of resizing the page; add it to the tag's content (${cite("DSN-21")}).`,
      });
    }
    if (metas.length === 0 && /<html[\s>]/i.test(text) && /<head[\s>]/i.test(text)) {
      findings.push({
        rules: ["DSN-21"],
        where: path,
        message: `this page shell writes <html> and <head> and no viewport meta, so a phone lays the page out at desktop width; add <meta name="viewport" content="width=device-width, initial-scale=1, ${RESIZES_CONTENT}"> (${cite("DSN-21")}).`,
      });
    }
  }
  return verdict("viewport-meta", findings);
}

export interface PageSpecAxeOptions {
  /** A page spec that owes no axe pass, by its path as handed in, with the reason. */
  notOwed?: readonly { spec: string; reason: string }[];
}

/** Every Playwright page spec runs axe on its page (`DSN-23`). */
export function checkPageSpecAxe(files: readonly PageFile[], options: PageSpecAxeOptions = {}): PageVerdict {
  const findings: PageFinding[] = [];
  const specs = new Set(files.filter(({ path, text }) => PAGE_SPEC.test(path) && /\.goto\s*\(/.test(stripComments(text))).map(({ path }) => path));
  const excused = new Set<string>();
  for (const entry of options.notOwed ?? []) {
    if (typeof entry.reason !== "string" || !/[\p{L}\p{N}]/u.test(entry.reason)) {
      findings.push({ rules: ["DSN-23"], where: entry.spec, message: `the notOwed entry gives no reason, so it excuses nothing; say why this spec owes no axe pass (${cite("DSN-23")}).` });
    } else if (!specs.has(entry.spec)) {
      findings.push({ rules: ["DSN-23"], where: entry.spec, message: `the notOwed entry names no page spec; remove it (${cite("DSN-23")}).` });
    } else {
      excused.add(entry.spec);
    }
  }
  for (const { path, text } of files) {
    if (!specs.has(path) || excused.has(path) || /\bexpectNoAxeViolations\s*\(/.test(stripComments(text))) continue;
    findings.push({
      rules: ["DSN-23"],
      where: path,
      message: `this page spec navigates and never calls expectNoAxeViolations, so nothing holds its page to WCAG 2.1 AA in every theme; call it from @yourfriendaaron/design-system/layout on each page and state the spec reaches (${cite("DSN-23")}).`,
    });
  }
  return verdict("page-spec-axe", findings);
}

/** A directory of generated output (coverage, reports, built bundles), which holds no page the app's source writes. */
const GENERATED_SEGMENT = /^(?:coverage|playwright-report|storybook-static|build|out|test-results)\//;

/** The app's files the page checks read, by repository path; none in a directory of generated output at the app's top level. */
function pageFiles(app: AppView): PageFile[] {
  return [...filesUnder(app.tree, app.path)]
    .filter(([relative]) => !GENERATED_SEGMENT.test(relative))
    .map(([relative, text]) => ({ path: `${app.path}/${relative}`, text }));
}

/** A page finding as `checkRepository` reports it: its place leads the message. */
const located = ({ rules, where, message }: PageFinding): PageFinding => ({ rules, where, message: `${where}: ${message}` });

export const viewportMetaCheck: Check = {
  name: "checkViewportMeta",
  enforces: ["DSN-21"],
  description:
    "The check viewport-meta: every viewport meta tag of an app carries interactive-widget=resizes-content, and every page shell (an index.html, a server-rendered page or a page built as a string, writing <html> and <head>) carries one (packages/conformance/test/page-checks.test.ts).",
  run: (app) => checkViewportMeta(pageFiles(app).filter(({ path }) => !isTestPath(path))).findings.map(located),
};

export const pageSpecAxeCheck: Check<{ pageSpecAxe?: PageSpecAxeOptions }> = {
  name: "checkPageSpecAxe",
  enforces: ["DSN-23"],
  description:
    "The check page-spec-axe: every Playwright page spec of an app (a *.spec.* file that calls .goto) calls expectNoAxeViolations, or is named in notOwed with its reason (packages/conformance/test/page-checks.test.ts).",
  run: (app) => {
    const notOwed = (app.own.pageSpecAxe?.notOwed ?? []).map((entry) => ({ ...entry, spec: `${app.path}/${entry.spec}` }));
    return checkPageSpecAxe(pageFiles(app), { notOwed }).findings.map(located);
  },
};
