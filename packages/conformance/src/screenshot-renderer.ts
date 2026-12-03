/**
 * Checks that every screenshot a test holds to a committed baseline is
 * compared in the pinned renderer, under an allowance too small to absorb a
 * real change (`SEC-19`: the image by digest renders what the baseline holds).
 *
 * A baseline is a baseline only against the browser build it was rendered in.
 * The same chromium version on another host draws text with other fonts and
 * hinting, and a whole suite then differs by a few percent of every page. The
 * pinned image renders the same screen byte-identically, so no allowance is
 * needed inside it. Two findings:
 *
 * - **renderer.** A Playwright configuration (`playwright.config.*`,
 *   `playwright.<name>.config.*`) whose suite compares screenshots refuses to
 *   load outside the pinned image: a top-level `if` whose condition reads
 *   `WF_VISUAL_IMAGE`, the variable the run in the pinned image sets to its
 *   reference, and whose branch throws. Its suite compares screenshots when
 *   the configuration names `toHaveScreenshot`, or a file under its directory
 *   calls `toHaveScreenshot`, `toMatchSnapshot` or `expectNoDrift`.
 * - **tolerance.** Every object literal in a file that names
 *   `toHaveScreenshot` or `NO_DRIFT_SCREENSHOT` and carries `maxDiffPixels`
 *   or `maxDiffPixelRatio` holds an allowance under the ceiling:
 *   `maxDiffPixels` from 0 to 100, or `maxDiffPixelRatio` from 0 to 0.0001.
 *   The ceiling keeps the allowance under a real change: a control moved
 *   from its label repaints a few hundred pixels.
 *
 * Read from the syntax tree; a number read from anything but a numeric
 * literal is not judged.
 *
 * Not caught: an allowance passed through a variable or a function's return;
 * a suite outside its configuration's directory; a guard that reads
 * `WF_VISUAL_IMAGE` under another name; a screenshot compared by a library
 * other than Playwright's.
 */

import ts from "typescript";
import type { Check } from "./check.js";
import { cite } from "./cite.js";

/** The variable a run in the pinned renderer sets to the image reference. */
export const RENDERER_VARIABLE = "WF_VISUAL_IMAGE";

/** The allowance band, in pixels and as a ratio of the image. */
export const MAX_DIFF_PIXELS = { min: 0, max: 100 } as const;
export const MAX_DIFF_PIXEL_RATIO = { max: 0.0001 } as const;

const CONFIG = /(^|\/)playwright(\.[A-Za-z0-9_-]+)?\.config\.[cm]?[jt]s$/;
const SOURCE = /\.[cm]?[jt]sx?$/;
const COMPARES = /\b(toHaveScreenshot|toMatchSnapshot|expectNoDrift)\s*\(/;
const OPTIONS_FILE = /\b(toHaveScreenshot|NO_DRIFT_SCREENSHOT)\b/;

export interface ScreenshotRendererOptions {
  /** Source files by repository-relative path: the configurations and the suites under them. */
  readonly files: ReadonlyMap<string, string>;
}

export interface ScreenshotRendererFinding {
  readonly file: string;
  readonly kind: "renderer" | "tolerance";
  readonly rules: string[];
  readonly message: string;
}

export interface ScreenshotRendererVerdict {
  readonly ok: boolean;
  readonly findings: ScreenshotRendererFinding[];
  readonly report: string;
}

function parse(path: string, text: string): ts.SourceFile {
  return ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, path.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
}

function directoryOf(path: string): string {
  const index = path.lastIndexOf("/");
  return index < 0 ? "" : path.slice(0, index + 1);
}

/** Whether the configuration's suite compares screenshots. */
function compares(config: string, files: ReadonlyMap<string, string>): boolean {
  if (/\btoHaveScreenshot\b/.test(files.get(config) ?? "")) return true;
  const dir = directoryOf(config);
  for (const [path, text] of files) {
    if (path !== config && path.startsWith(dir) && SOURCE.test(path) && !path.includes("/node_modules/") && COMPARES.test(text)) return true;
  }
  return false;
}

/** Whether a node's subtree holds a `throw`. */
function throws(node: ts.Node): boolean {
  if (ts.isThrowStatement(node)) return true;
  return ts.forEachChild(node, throws) ?? false;
}

/** A top-level `if` that reads the renderer variable and throws. */
function guarded(source: ts.SourceFile): boolean {
  const reads = (text: string): boolean => text.includes(RENDERER_VARIABLE);
  // The variable read into a top-level constant counts where the `if` reads the constant.
  const aliases = new Set<string>();
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name) && declaration.initializer !== undefined && reads(declaration.initializer.getText(source))) {
        aliases.add(declaration.name.text);
      }
    }
  }
  return source.statements.some((statement) => {
    if (!ts.isIfStatement(statement)) return false;
    const condition = statement.expression.getText(source);
    const named = reads(condition) || [...aliases].some((alias) => new RegExp(`\\b${alias}\\b`).test(condition));
    return named && throws(statement.thenStatement);
  });
}

/** A numeric literal's value, a negated one's included; undefined for anything else. */
function literal(expression: ts.Expression): number | undefined {
  if (ts.isNumericLiteral(expression)) return Number(expression.text.replace(/_/g, ""));
  if (ts.isPrefixUnaryExpression(expression) && expression.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(expression.operand)) {
    return -Number(expression.operand.text);
  }
  return undefined;
}

interface Allowance {
  readonly pixels?: number;
  readonly ratio?: number;
  readonly line: number;
}

/** Each object literal carrying `maxDiffPixels` or `maxDiffPixelRatio`, with their literal values. */
function allowances(source: ts.SourceFile): Allowance[] {
  const found: Allowance[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isObjectLiteralExpression(node)) {
      let pixels: number | undefined;
      let ratio: number | undefined;
      let named = false;
      for (const property of node.properties) {
        if (!ts.isPropertyAssignment(property)) continue;
        const name = ts.isIdentifier(property.name) || ts.isStringLiteral(property.name) ? property.name.text : "";
        if (name === "maxDiffPixels") {
          named = true;
          pixels = literal(property.initializer);
        } else if (name === "maxDiffPixelRatio") {
          named = true;
          ratio = literal(property.initializer);
        }
      }
      if (named) {
        found.push({
          ...(pixels === undefined ? {} : { pixels }),
          ...(ratio === undefined ? {} : { ratio }),
          line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** Why an allowance is outside the band, or undefined when it is in it. */
function outsideBand(allowance: Allowance): string | undefined {
  const { pixels, ratio } = allowance;
  if (pixels === undefined && ratio === undefined) return undefined;
  if (pixels !== undefined && (pixels < MAX_DIFF_PIXELS.min || pixels > MAX_DIFF_PIXELS.max)) {
    return `sets maxDiffPixels ${String(pixels)}, outside ${String(MAX_DIFF_PIXELS.min)} to ${String(MAX_DIFF_PIXELS.max)}, so it ${pixels > MAX_DIFF_PIXELS.max ? "absorbs a real change" : "is no pixel count"}`;
  }
  if (ratio !== undefined && pixels === undefined && (ratio < 0 || ratio > MAX_DIFF_PIXEL_RATIO.max)) {
    return `sets maxDiffPixelRatio ${String(ratio)}, outside 0 to ${String(MAX_DIFF_PIXEL_RATIO.max)}, so it ${ratio < 0 ? "is no ratio" : "absorbs a real change"}`;
  }
  return undefined;
}

/** Holds every screenshot configuration to the pinned renderer and every screenshot allowance to the band. */
export function checkScreenshotRenderer(options: ScreenshotRendererOptions): ScreenshotRendererVerdict {
  const findings: ScreenshotRendererFinding[] = [];
  const rules = ["SEC-19"];
  const cites = rules.map(cite).join(", ");
  for (const [path, text] of [...options.files].sort(([a], [b]) => a.localeCompare(b))) {
    if (!SOURCE.test(path) || path.includes("/node_modules/")) continue;
    const isConfig = CONFIG.test(path);
    const comparing = isConfig && compares(path, options.files);
    if (!comparing && !OPTIONS_FILE.test(text)) continue;
    const source = parse(path, text);
    if (comparing && !guarded(source)) {
      findings.push({
        file: path,
        kind: "renderer",
        rules,
        message: `${path}: its suite compares screenshots, but it loads outside the pinned renderer; refuse at load when ${RENDERER_VARIABLE} is unset (\`if (process.env["${RENDERER_VARIABLE}"] === undefined) throw …\`) and run it in the pinned image with ${RENDERER_VARIABLE} set to its reference (${cites})`,
      });
    }
    for (const allowance of allowances(source)) {
      const why = outsideBand(allowance);
      if (why === undefined) continue;
      findings.push({
        file: path,
        kind: "tolerance",
        rules,
        message: `${path}:${String(allowance.line)}: a screenshot allowance that ${why}; set maxDiffPixels from ${String(MAX_DIFF_PIXELS.min)} to ${String(MAX_DIFF_PIXELS.max)} (${cites})`,
      });
    }
  }
  const report = findings.length === 0 ? "screenshot-renderer: every screenshot is compared in the pinned renderer under the allowance ceiling" : findings.map((f) => f.message).join("\n");
  return { ok: findings.length === 0, findings, report };
}

/** The register's entry: run once over the repository's Playwright configurations and the sources under them (`readRepository` reads them under apps/ and packages/). */
export const screenshotRendererCheck: Check = {
  name: "checkScreenshotRenderer",
  enforces: ["SEC-19"],
  description:
    "The check screenshot-renderer: every Playwright configuration whose suite compares screenshots refuses to load outside the pinned renderer (WF_VISUAL_IMAGE unset), and every screenshot allowance is at most 100 pixels or a ratio of 0.0001 (packages/conformance/test/screenshot-renderer.test.ts).",
  runOnce: ({ tree }) =>
    checkScreenshotRenderer({ files: tree.files }).findings.map(({ file, rules, message }) => ({ app: file.split("/").slice(0, 2).join("/"), rules, message })),
};
