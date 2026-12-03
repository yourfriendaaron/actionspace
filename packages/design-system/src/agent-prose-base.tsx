/**
 * What `AgentProse` (`./agent-prose.tsx`) shares with its split placeholder
 * (`./lazy/agent-prose.tsx`), none of it the Markdown parser: its props and
 * their check, and a reply as plain paragraphs. The placeholder draws the
 * whole reply that way until the parser's chunk loads; `AgentProse` draws
 * the part past its parse budget that way, so both keep every word on
 * screen at the reply's type size.
 */

import type { ReactNode } from "react";
import { oneOf, refuseEscapeHatches } from "./refusals.js";

const HEADING_LEVELS = [1, 2, 3, 4, 5, 6] as const;

/** A document heading level, `h1` to `h6`. */
export type HeadingLevel = (typeof HEADING_LEVELS)[number];

export interface AgentProseProps {
  /** The model's reply, in GitHub-flavoured Markdown. */
  text: string;
  /**
   * The level the reply's top heading takes on this page: each deeper
   * heading takes the next, at most `h6`. Without it a heading renders as
   * styled heading text, not a document heading.
   */
  headingLevel?: HeadingLevel;
}

/** The props checked as `AgentProse` takes them: no escape hatch, and a heading level from 1 to 6 or none. */
export function proseLevel(props: AgentProseProps): HeadingLevel | undefined {
  refuseEscapeHatches("AgentProse", props);
  return props.headingLevel === undefined ? undefined : oneOf("AgentProse", "headingLevel", HEADING_LEVELS, props.headingLevel);
}

/**
 * The reply as every path reads it (the placeholder, the parsed part, the
 * plain rest and their budgets): a carriage return, alone or before a line
 * feed, is one line feed.
 */
export function replyText(props: AgentProseProps): string {
  return String(props.text).replace(/\r\n?/g, "\n");
}

/** The most of a reply drawn as separate paragraphs: thousands of them cost more to draw than their text. */
const MAX_PARAGRAPHED = 32 * 1024;

/** `at`, or one before it where `at` would split a surrogate pair. */
export function cutAt(text: string, at: number): number {
  const code = text.charCodeAt(at - 1);
  return code >= 0xd800 && code <= 0xdbff ? at - 1 : at;
}

/** Text past a budget: one text node, its line breaks kept by the stylesheet. */
export function PlainRest(props: { text: string }): ReactNode {
  return <p data-cf="agent-prose-rest">{props.text}</p>;
}

/**
 * The text as paragraphs split at blank lines, each line break kept, nothing
 * in it read as markup; past `MAX_PARAGRAPHED` characters, the rest as one
 * `PlainRest`.
 */
export function PlainProse(props: { text: string }): ReactNode {
  const cut = props.text.length > MAX_PARAGRAPHED ? cutAt(props.text, MAX_PARAGRAPHED) : props.text.length;
  return (
    <>
      {props.text
        .slice(0, cut)
        .split(/\n[ \t]*\n/)
        .filter((block) => block.trim() !== "")
        .map((block, index) => (
          // A paragraph's place is its identity: a streamed token changes the last one and keeps the rest.
          <p key={index}>
            {block.split("\n").flatMap((line, at) => (at === 0 ? [line] : [<br key={at} />, line]))}
          </p>
        ))}
      {cut < props.text.length && <PlainRest text={props.text.slice(cut)} />}
    </>
  );
}
