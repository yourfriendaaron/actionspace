/**
 * Text an agent's pipeline carries, shown to a person (`DSN-27`).
 *
 * - `ExternalText` renders ingested text a capability wrapped for the model
 *   (`SEC-08a`, `wrapExternal` in `@yourfriendaaron/capability`): the
 *   `<tag source="external" …>` wrapper is taken off and the tags it sealed
 *   inside (`<\name`, `<\/name`) read as written, so the person sees what the
 *   source said and none of the model-facing markup. Plain text nodes only.
 * - `AgentProse` renders a model's reply as GitHub-flavoured Markdown
 *   (`./agent-prose.tsx`). It is exported from here so `buildAppUi` can swap
 *   that module for its split wrapper and keep the Markdown parser off the
 *   first load.
 */

import type { ReactNode } from "react";
import { refuseEscapeHatches } from "./refusals.js";

export { AgentProse } from "./agent-prose.js";
export type { AgentProseProps, HeadingLevel } from "./agent-prose-base.js";

/** A tag `wrapExternal` sealed: `<\name` or `<\/name`. */
const SEALED = /<\\(\/?)(?=[A-Za-z_])/g;

/** The opener's marker after its name; its attribute values are escaped, so none holds a `>`. */
const SOURCE_MARK = ' source="external"';
/** The longest tag name `wrapExternal` writes. */
const MAX_TAG = 64;

const isNameStart = (code: number): boolean =>
  (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
const isNameChar = (code: number): boolean => isNameStart(code) || (code >= 48 && code <= 57);

/** The tag name starting at `from`, or nothing; read whole, so a longer name is never a shorter one. */
function tagName(text: string, from: number): string | undefined {
  if (!isNameStart(text.charCodeAt(from))) return undefined;
  let end = from + 1;
  while (end < text.length && isNameChar(text.charCodeAt(end))) end += 1;
  return text.slice(from, end);
}

/** Every `\n</name>` by name, in order: the position of its line break. */
function closersByName(text: string): Map<string, number[]> {
  const closers = new Map<string, number[]>();
  for (let at = text.indexOf("\n</"); at >= 0; at = text.indexOf("\n</", at + 1)) {
    const name = tagName(text, at + 3);
    if (name === undefined || text.charCodeAt(at + 3 + name.length) !== 62) continue;
    const list = closers.get(name) ?? [];
    list.push(at);
    closers.set(name, list);
  }
  return closers;
}

/**
 * The text a person reads: every whole wrapper taken off, its sealed tags as
 * the source wrote them. A wrapper is `<name source="external" …>\n`, its
 * body, then the first `\n</name>` after it; wrappers are taken left to
 * right and never nest. Linear in the text: the closers are indexed in one
 * pass and each opener takes the next closer of its name, so text full of
 * openers that never close costs no rescan.
 */
export function unwrapExternal(text: string): string {
  const closers = closersByName(text);
  const next = new Map<string, number>();
  const out: string[] = [];
  let cursor = 0;
  let gt = -1;
  for (let open = text.indexOf("<", cursor); open >= 0; open = text.indexOf("<", open + 1)) {
    if (open < cursor) continue;
    const name = tagName(text, open + 1);
    if (name === undefined || name.length > MAX_TAG) continue;
    const marked = open + 1 + name.length;
    if (!text.startsWith(SOURCE_MARK, marked)) continue;
    // The next `>` moves only forward, so finding it costs one pass in all.
    if (gt < marked) gt = text.indexOf(">", marked);
    if (gt < 0) break;
    if (text.charCodeAt(gt + 1) !== 10) continue;
    const bodyStart = gt + 2;
    const list = closers.get(name) ?? [];
    let index = next.get(name) ?? 0;
    while (index < list.length && (list[index] ?? 0) < bodyStart) index += 1;
    next.set(name, index);
    const close = list[index];
    if (close === undefined) continue;
    out.push(text.slice(cursor, open), text.slice(bodyStart, close).replace(SEALED, "<$1"));
    cursor = close + 3 + name.length + 1;
  }
  out.push(text.slice(cursor));
  return out.join("");
}

/** Lines as text with `<br />` between them, so a line break in the source stays one. */
function withBreaks(text: string, key: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  text.split("\n").forEach((line, index) => {
    if (index > 0) nodes.push(<br key={`${key}-br-${String(index)}`} />);
    nodes.push(line);
  });
  return nodes;
}

export interface ExternalTextProps {
  /** The field as the capability returned it, wrapped or not. */
  text: string;
}

export function ExternalText(props: ExternalTextProps): ReactNode {
  refuseEscapeHatches("ExternalText", props);
  return <span data-cf="external-text">{withBreaks(unwrapExternal(String(props.text)), "external")}</span>;
}
