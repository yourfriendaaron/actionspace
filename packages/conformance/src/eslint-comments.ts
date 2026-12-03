/**
 * An ESLint directive comment read as ESLint reads it, shared by
 * `require-disable-reason` and `checkSuppressions` (`WF-19`): the comment's
 * text trimmed, split at the first whitespace-dashes-whitespace into its body
 * and description, and a label followed by whitespace or the end. A
 * configuration comment (`eslint <rule>: <severity>`) counts in a block
 * comment only, as ESLint takes it.
 */

export type DirectiveKind = "disable" | "config";

export interface Directive {
  kind: DirectiveKind;
  /** `eslint-disable`, `eslint-disable-line`, `eslint-disable-next-line` or `eslint`. */
  label: string;
  /** What follows the label, before the description. */
  body: string;
  /** Whether a description after `--` says something. */
  described: boolean;
  /** For a configuration comment, whether its rule list names an `actionspace/` rule once its escapes are decoded. */
  namesPackRule: boolean;
}

const LABEL = /^(eslint(?:-disable(?:-next-line|-line)?|-enable|-env)?)(?:\s|$)/;
const PACK_KEY = /(?:^|[\s,{])["']?actionspace\/[\w-]+["']?\s*:/;

/** A rule list with its JavaScript and JSON string escapes decoded, as ESLint reads a quoted key. */
function decoded(text: string): string {
  return text
    .replace(/\\u\{([0-9a-fA-F]+)\}/g, (_, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
    .replace(/\\x([0-9a-fA-F]{2})/g, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
    .replace(/\\([\s\S])/g, "$1");
}

/** The directive a comment holds, or undefined. `block` is whether it is a block comment. */
export function parseDirective(value: string, block: boolean): Directive | undefined {
  const text = value.trim();
  const split = /\s-{2,}\s/.exec(text);
  const head = split === null ? text : text.slice(0, split.index);
  const description = split === null ? "" : text.slice(split.index + split[0].length);
  const label = LABEL.exec(head)?.[1];
  if (label === undefined || label === "eslint-enable" || label === "eslint-env") return undefined;
  const body = head.slice(label.length).trim();
  if (label === "eslint") {
    if (!block || body === "") return undefined;
    return { kind: "config", label, body, described: /\S/.test(description), namesPackRule: PACK_KEY.test(decoded(body)) };
  }
  return { kind: "disable", label, body, described: /\S/.test(description), namesPackRule: false };
}

/** Whether a comment's text is a directive of any kind, enable included: no reason for another. */
export function isDirectiveText(value: string): boolean {
  return /^eslint(?:-|\s|$)/.test(value.trim());
}
