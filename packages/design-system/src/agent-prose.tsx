/**
 * `AgentProse` renders a model's reply as GitHub-flavoured Markdown, built as
 * React elements and never as HTML (`DSN-27`; `react-markdown` with
 * `remark-gfm`, no raw-HTML plugin): paragraphs with their line breaks,
 * lists, task lists as disabled checkboxes named by their item, code,
 * emphasis, strikethrough, blockquotes, Carbon data tables in a scrollable
 * group, footnotes, and links, bare URLs included. A link opens only for
 * `http:`, `https:` and `mailto:`, in a new tab with
 * `rel="noopener noreferrer"`, its destination shown as text after it,
 * isolated left to right (the host; for a `mailto:` every recipient, its
 * subject and whether it prefills a message, its other header fields
 * dropped from the link), and
 * named as its description, bidirectional controls dropped from it and from
 * the label, so a label cannot hide where it leads; a `mailto:` with no
 * recipient or with a fragment, and any other target, render as their text.
 * An image is its alt text linking to the image under the same rules, never
 * an `<img>`, so a reply loads nothing. HTML in the reply is text. A heading
 * is a real heading element only when the caller passes `headingLevel`,
 * because only the caller knows the page's outline; without it a heading is
 * styled heading text. Footnote and task ids carry a prefix per instance, so
 * two replies on one page never share one.
 *
 * The parser's time grows with the reply's length times the quotes and list
 * items it opens, and with a paragraph's length times the emphasis,
 * strikethrough, `]` and backtick delimiters it holds, so the reply is parsed
 * up to a budget (`parsedPart`) and the rest shows as plain paragraphs.
 *
 * `buildAppUi` loads this module in a chunk of its own (`./lazy/agent-prose.tsx`);
 * an app imports `AgentProse` from the package as always.
 */

import {
  Link,
  ListItem,
  OrderedList,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  UnorderedList,
} from "@carbon/react";
import { createContext, use, useId, useMemo, type ComponentProps, type ReactNode } from "react";
import Markdown, { type Components, type ExtraProps, type Options } from "react-markdown";
import remarkGfm from "remark-gfm";
import { cutAt, PlainRest, proseLevel, replyText, type AgentProseProps, type HeadingLevel } from "./agent-prose-base.js";

const SAFE_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);

/** A percent-encoded part as text; a malformed escape stays as written. */
function decoded(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}

/** The fields of a `mailto:` that name a recipient (RFC 6068 §2). */
const RECIPIENT_FIELDS = new Set(["to", "cc", "bcc"]);

/** The most characters of a `mailto:` subject the destination shows; a longer one ends in an ellipsis. */
const SUBJECT_SHOWN = 40;

/**
 * A `mailto:` as the reader is shown it: every recipient it addresses (the
 * addresses before the `?`, then each `to`, `cc` and `bcc` field), its
 * subject and whether it prefills a message, with the link it opens holding
 * only those fields. Any other header field, and a second subject or body,
 * is dropped, so the draft holds nothing the reader was not shown. A `+` is
 * part of an address or a subject here, never a space, so the query is not
 * read as a form.
 */
function mailDraft(url: URL): { href: string; recipients: string[]; subject: string; body: boolean } {
  const lists = [url.pathname];
  const kept: string[] = [];
  let subject: string | undefined;
  let body: string | undefined;
  for (const field of url.search.replace(/^\?/, "").split("&")) {
    const at = field.indexOf("=");
    if (at < 0) continue;
    const name = decoded(field.slice(0, at)).toLowerCase();
    const value = field.slice(at + 1);
    if (RECIPIENT_FIELDS.has(name)) lists.push(value);
    else if (name === "subject" && subject === undefined) subject = value;
    else if (name === "body" && body === undefined) body = value;
    else continue;
    kept.push(field);
  }
  return {
    href: `mailto:${url.pathname}${kept.length === 0 ? "" : `?${kept.join("&")}`}`,
    recipients: lists
      .flatMap((list) => decoded(list).split(","))
      .map((address) => address.trim())
      .filter((address) => address !== ""),
    // A quote mark in the subject would close the quoted subject it is shown in and pass its rest off as
    // the destination's own words, so it shows as an apostrophe.
    subject: shown(decoded(subject ?? "")).replace(/\s+/g, " ").replaceAll('"', "'").trim(),
    body: decoded(body ?? "") !== "",
  };
}

/** A `mailto:`'s destination: its recipients, then its subject, cut to a readable length, then whether it prefills a message. */
function mailDestination(draft: { recipients: string[]; subject: string; body: boolean }): string {
  const subject = [...draft.subject];
  const cut = subject.length > SUBJECT_SHOWN ? `${subject.slice(0, SUBJECT_SHOWN).join("").trimEnd()}…` : draft.subject;
  return [
    draft.recipients.join(", "),
    ...(cut === "" ? [] : [`subject "${cut}"`]),
    ...(draft.body ? ["with a prefilled message"] : []),
  ].join(", ");
}

/**
 * The link's URL when it is absolute and on the allowlist, with the
 * destination a reader sees beside its label: the host without `www.` for
 * `http:` and `https:`; for `mailto:` every recipient, the subject and
 * whether a message is prefilled (`mailDraft`); with no bidirectional
 * control character to reorder what it shows. Nothing otherwise, and
 * nothing for a `mailto:` that names no recipient or carries a fragment,
 * which a mail client may read as part of an address the reader is not shown.
 */
function safeLink(target: string): { href: string; destination: string } | undefined {
  let url: URL;
  try {
    url = new URL(target);
  } catch {
    return undefined;
  }
  if (!SAFE_PROTOCOLS.has(url.protocol)) return undefined;
  if (url.protocol !== "mailto:") return { href: url.href, destination: shown(url.hostname.replace(/^www\./, "")) };
  if (url.hash !== "") return undefined;
  const draft = mailDraft(url);
  return draft.recipients.length === 0 ? undefined : { href: draft.href, destination: shown(mailDestination(draft)) };
}

/** The bidirectional controls: embeddings, overrides, isolates and the directional marks. */
const BIDI_CONTROLS = /[؜‎‏‪-‮⁦-⁩]/g;

/** A destination as the reader sees it, without a control that would reorder it. */
function shown(destination: string): string {
  return destination.replace(BIDI_CONTROLS, "");
}

/** A Markdown (mdast) or HTML (hast) node, as the passes below read either tree. */
interface TreeNode {
  type: string;
  value?: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: TreeNode[];
}

/** Nesting deeper than this renders as its text: a reply needs a quote in a list, not a thousand levels. */
const MAX_DEPTH = 32;

/** A container marker opening a line or following another: a quote, a bullet or a number. */
const MARKER = /[ \t]*(?:>|(?:[-*+]|\d{1,9}[.)])(?=[ \t]|$))[ \t]*/y;

/**
 * The text with no line opening more than `MAX_DEPTH` containers: the next
 * marker is escaped, so it and the rest read as text. The parser's time for
 * markers on one line grows with their square, and its autolink pass recurses
 * once per level, so an unbounded run would stall or overflow the stack.
 */
function boundNesting(text: string): string {
  return text
    .split("\n")
    .map((line) => {
      MARKER.lastIndex = 0;
      for (let count = 0; ; count += 1) {
        const start = MARKER.lastIndex;
        const match = MARKER.exec(line);
        if (match === null) return line;
        if (count < MAX_DEPTH) continue;
        const marker = match[0].trim();
        const at = start + match[0].indexOf(marker) + (/^\d/.test(marker) ? marker.length - 1 : 0);
        return `${line.slice(0, at)}\\${line.slice(at)}`;
      }
    })
    .join("\n");
}

/** The Markdown nodes that hold blocks, where an HTML block becomes a paragraph of its text. */
const FLOW = new Set(["root", "blockquote", "listItem", "footnoteDefinition"]);
/** The Markdown nodes that hold inline content, flattened to one text node past `MAX_DEPTH`. */
const PHRASING = new Set(["paragraph", "heading", "emphasis", "strong", "delete", "link", "linkReference", "tableCell"]);

/** The text a node holds, in order, read without recursion so no depth exhausts the stack. */
function textOf(node: TreeNode): string {
  const parts: string[] = [];
  const stack: TreeNode[] = [node];
  for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
    if (typeof next.value === "string") parts.push(next.value);
    for (const child of [...(next.children ?? [])].reverse()) stack.push(child);
  }
  return parts.join("");
}

/**
 * The Markdown tree before it becomes HTML: an HTML node becomes its text (a
 * paragraph of it where blocks go), so nothing a reply writes is parsed as
 * HTML or dropped; and content nested past `MAX_DEPTH` becomes its text.
 */
function guardMarkdown(tree: TreeNode): void {
  const stack: [TreeNode, number][] = [[tree, 0]];
  for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
    const [node, depth] = next;
    if (node.children === undefined) continue;
    if (depth >= MAX_DEPTH && node.type !== "root" && FLOW.has(node.type)) {
      node.children = [{ type: "paragraph", children: [{ type: "text", value: textOf(node) }] }];
      continue;
    }
    if (depth >= MAX_DEPTH && PHRASING.has(node.type)) {
      node.children = [{ type: "text", value: textOf(node) }];
      continue;
    }
    node.children = node.children.map((child) => {
      if (child.type !== "html") return child;
      const shownAsText = { type: "text", value: child.value ?? "" };
      return FLOW.has(node.type) ? { type: "paragraph", children: [shownAsText] } : shownAsText;
    });
    for (const child of node.children) stack.push([child, depth + 1]);
  }
}

/** HTML elements that are blocks, so a line ending beside one is layout, not a break the reader sees. */
const BLOCK = new Set([
  "blockquote", "br", "div", "h1", "h2", "h3", "h4", "h5", "h6", "hr", "li", "ol", "p", "pre", "section",
  "table", "tbody", "td", "th", "thead", "tr", "ul",
]);

const isBlock = (node: TreeNode | undefined): boolean =>
  node === undefined || (node.type === "element" && BLOCK.has(node.tagName ?? ""));

const classes = (node: TreeNode | undefined): unknown[] => {
  const value = node?.properties?.["className"];
  return Array.isArray(value) ? value : [];
};

/** What the HTML pass needs: the instance's id prefix, the caller's heading level, the headings met. */
interface Tidy {
  prefix: string;
  level: HeadingLevel | undefined;
  headings: TreeNode[];
  tasks: number;
}

/**
 * Names a task item's checkbox by the item's text: the inline content after
 * the box goes into a span the box is labelled by.
 */
function labelTask(item: TreeNode, tidy: Tidy): void {
  // A loose item holds its box in its first paragraph; a tight one holds it directly.
  const first = item.children?.find((child) => child.type === "element");
  const holder = first?.tagName === "p" ? first : item;
  const children = holder.children ?? [];
  const box = children[0];
  if (box?.tagName !== "input") return;
  let end = 1;
  while (end < children.length && !(children[end]?.type === "element" && BLOCK.has(children[end]?.tagName ?? ""))) end += 1;
  const id = `${tidy.prefix}task-${String((tidy.tasks += 1))}`;
  box.properties = { ...box.properties, ariaLabelledBy: [id] };
  holder.children = [box, { type: "element", tagName: "span", properties: { id }, children: children.slice(1, end) }, ...children.slice(end)];
}

/**
 * The HTML tree before it becomes elements: a line ending in the text is a
 * `<br>` and one between blocks is dropped; a link's text and an image's alt
 * text lose their bidirectional controls; footnote ids take the instance's
 * prefix; nested lists are marked; task boxes are named.
 */
function tidyHtml(parent: TreeNode, tidy: Tidy, inPre: boolean, inLink: boolean, nested: boolean): void {
  const children = parent.children ?? [];
  const out: TreeNode[] = [];
  children.forEach((child, index) => {
    if (child.type === "text") {
      const value = inLink ? shown(child.value ?? "") : (child.value ?? "");
      if (inPre) {
        out.push({ type: "text", value });
        return;
      }
      if (/^\n+$/.test(value) && (parent.type === "root" || isBlock(children[index - 1]) || isBlock(children[index + 1]))) return;
      value.split("\n").forEach((line, at) => {
        if (at > 0) out.push({ type: "element", tagName: "br", properties: {}, children: [] });
        if (line !== "") out.push({ type: "text", value: line });
      });
      return;
    }
    if (child.type !== "element") {
      out.push(child);
      return;
    }
    const tag = child.tagName ?? "";
    const properties = (child.properties ??= {});
    if (properties["id"] === "footnote-label") properties["id"] = `${tidy.prefix}footnote-label`;
    else if (/^h[1-6]$/.test(tag)) tidy.headings.push(child);
    const described = properties["ariaDescribedBy"];
    if (Array.isArray(described)) {
      properties["ariaDescribedBy"] = described.map((id) => (id === "footnote-label" ? `${tidy.prefix}footnote-label` : id));
    }
    if (tag === "img" && typeof properties["alt"] === "string") properties["alt"] = shown(properties["alt"]);
    if ((tag === "ul" || tag === "ol") && nested) properties["dataNested"] = true;
    if (tag === "li" && classes(child).includes("task-list-item")) labelTask(child, tidy);
    tidyHtml(child, tidy, inPre || tag === "pre", inLink || tag === "a", nested || tag === "li");
    if (tag === "pre") {
      // A fenced block's text ends with the line ending before its closing fence.
      const last = child.children?.[0]?.children?.at(-1);
      if (last?.type === "text" && last.value?.endsWith("\n") === true) last.value = last.value.slice(0, -1);
    }
    out.push(child);
  });
  parent.children = out;
}

/**
 * Headings by rank: the reply's shallowest heading takes the caller's level
 * and each deeper one the next, so no level is skipped, at most `h6`.
 * Without a level, a heading is a paragraph of strong text.
 */
function rankHeadings(tidy: Tidy): void {
  const depths = [...new Set(tidy.headings.map((heading) => Number(heading.tagName?.slice(1))))].sort((a, b) => a - b);
  for (const heading of tidy.headings) {
    const rank = depths.indexOf(Number(heading.tagName?.slice(1)));
    if (tidy.level !== undefined) {
      heading.tagName = `h${String(Math.min(6, tidy.level + rank))}`;
      continue;
    }
    heading.tagName = "p";
    heading.properties = { dataCf: "agent-heading" };
    heading.children = [{ type: "element", tagName: "strong", properties: {}, children: heading.children ?? [] }];
  }
}

/** Whether an element renders inside a link, where an image's link would nest in it. */
const InLink = createContext(false);

/** An element's props as the Markdown renderer passes them, with the HTML node it came from. */
type Props<Tag extends "a" | "img" | "input" | "li" | "ol" | "table" | "td" | "th" | "thead" | "tbody" | "tr" | "ul"> =
  ComponentProps<Tag> & ExtraProps;

/**
 * A link out of the reply: opened only on the allowlist, in a new tab, its
 * destination after it as its description; otherwise its label as text.
 */
function Outbound(props: { target: string; children: ReactNode }): ReactNode {
  const to = useId();
  const link = safeLink(props.target);
  if (link === undefined) return <span>{props.children}</span>;
  // The model writes the label; the destination beside it is the one the link opens,
  // and a screen reader hears it as the link's description. The label carries no
  // bidirectional control and the destination is isolated left to right, so no text
  // around it reorders what it shows.
  return (
    <>
      <Link href={link.href} target="_blank" rel="noopener noreferrer" aria-describedby={to}>
        <InLink value>{props.children}</InLink>
      </Link>{" "}
      <span id={to} data-cf="agent-link-destination" dir="ltr">
        ({link.destination})
      </span>
    </>
  );
}

/**
 * A link: a footnote's in-page link as itself, or as its text inside another
 * link's label, where it would nest; any other through `Outbound`.
 */
function ProseLink({ node, href, children, ...rest }: Props<"a">): ReactNode {
  const inLink = use(InLink);
  const properties = node?.properties ?? {};
  const footnote = "dataFootnoteRef" in properties || "dataFootnoteBackref" in properties;
  if (footnote && typeof href === "string" && href.startsWith("#")) {
    // The reference keeps its id, so the footnote's link back still lands on it.
    if (inLink) return <span id={rest.id}>{children}</span>;
    return (
      <Link href={href} id={rest.id} aria-describedby={rest["aria-describedby"]} aria-label={rest["aria-label"]}>
        {children}
      </Link>
    );
  }
  return <Outbound target={typeof href === "string" ? href : ""}>{children}</Outbound>;
}

/** An image: its alt text, linking to the image when it is not already inside a link. Never an `<img>`. */
function ProseImage({ src, alt }: Props<"img">): ReactNode {
  const inLink = use(InLink);
  const label = shown(typeof alt === "string" ? alt : "") || "Image";
  if (inLink || typeof src !== "string") return <span data-cf="agent-image">{label}</span>;
  return (
    <span data-cf="agent-image">
      <Outbound target={src}>{label}</Outbound>
    </span>
  );
}

/** A task item's box: disabled, so it is read and never ticked, and out of the tab order. */
function TaskBox({ node, checked, "aria-labelledby": labelledBy }: Props<"input">): ReactNode {
  if (node?.properties["type"] !== "checkbox") return null;
  return <input type="checkbox" checked={checked === true} disabled readOnly aria-labelledby={labelledBy} />;
}

const nestedList = (node: TreeNode | undefined): boolean => node?.properties?.["dataNested"] === true;

function ProseBullets({ node, children }: Props<"ul">): ReactNode {
  const tasks = classes(node).includes("contains-task-list");
  return (
    <UnorderedList nested={nestedList(node)} {...(tasks ? { "data-cf": "agent-tasks" } : {})}>
      {children}
    </UnorderedList>
  );
}

/** A numbered list on the browser's own markers, which honour `start`; Carbon's counter list ignores it. */
function ProseNumbers({ node, start, children }: Props<"ol">): ReactNode {
  return (
    <OrderedList native nested={nestedList(node)} {...(start === undefined || start === 1 ? {} : { start })}>
      {children}
    </OrderedList>
  );
}

function ProseItem({ node, id, children }: Props<"li">): ReactNode {
  const task = classes(node).includes("task-list-item");
  return (
    <ListItem {...(id === undefined ? {} : { id })} {...(task ? { "data-cf": "agent-task" } : {})}>
      {children}
    </ListItem>
  );
}

/**
 * A table: Carbon's data table, in a group that scrolls sideways inside the
 * reply so a wide table never widens the page (`DSN-21`), and takes focus so
 * a keyboard can scroll it.
 */
function ProseTable({ children }: Props<"table">): ReactNode {
  return (
    <div data-cf="agent-table" role="group" tabIndex={0} aria-label="Table">
      <Table size="sm">{children}</Table>
    </div>
  );
}

/** A column's alignment from the delimiter row, as an attribute the stylesheet reads, never an inline style. */
const aligned = (node: TreeNode | undefined): { "data-align"?: string } => {
  const align = node?.properties?.["align"];
  return typeof align === "string" ? { "data-align": align } : {};
};

const COMPONENTS: Components = {
  a: ProseLink,
  img: ProseImage,
  input: TaskBox,
  ul: ProseBullets,
  ol: ProseNumbers,
  li: ProseItem,
  table: ProseTable,
  thead: ({ children }: Props<"thead">) => <TableHead>{children}</TableHead>,
  tbody: ({ children }: Props<"tbody">) => <TableBody>{children}</TableBody>,
  tr: ({ children }: Props<"tr">) => <TableRow>{children}</TableRow>,
  th: ({ node, children }: Props<"th">) => <TableHeader {...aligned(node)}>{children}</TableHeader>,
  td: ({ node, children }: Props<"td">) => <TableCell {...aligned(node)}>{children}</TableCell>,
};

const REMARK_PLUGINS: Options["remarkPlugins"] = [remarkGfm, () => guardMarkdown];

/** The most of a reply parsed as Markdown, in characters: the parser's time grows with length, a table's fastest. */
const MAX_PARSED = 32 * 1024;

/**
 * The budget for container changes, each weighed by how far into the reply it
 * sits: the parser copies every event before a quote or list it closes, so a
 * reply that keeps opening and closing them parses in time that grows with
 * their count times the reply's length.
 */
const MAX_CHANGE_COST = 3_000_000;

/** The most columns a line's container markers may span: `MAX_DEPTH` levels of the widest list marker, `10. `. */
const MAX_INDENT = 4 * MAX_DEPTH;

/** A line's container markers with each list number made one: lines that open the same containers share it. */
const shape = (markers: string): string => markers.replace(/\d+/g, "1");

/**
 * The budget for inline delimiters, in characters of their paragraph each one
 * crosses. A closing emphasis, strong or strikethrough run and a `]` walk back
 * through their paragraph for an opener, and a backtick run scans ahead
 * through it for a closer, so a paragraph dense with nested or unmatched ones
 * parses in time that grows with their count times its length. Sized so the
 * costliest shape measured, nested emphasis and strong, parses at the bound
 * in about 50 ms.
 */
const MAX_DELIMITER_COST = 800_000;

/**
 * How the parser classes the character beside a delimiter run, by UTF-16
 * code unit as it reads them: 1 whitespace or none, 2 punctuation, 0 other.
 */
function flank(code: number): 0 | 1 | 2 {
  if (Number.isNaN(code)) return 1;
  const char = String.fromCharCode(code);
  if (/\s/.test(char)) return 1;
  return /\p{P}|\p{S}/u.test(char) ? 2 : 0;
}

/** Whether a run of `marker` can close emphasis, strong or strikethrough, by the parser's flanking rules. */
function closes(text: string, from: number, to: number): boolean {
  const marker = text[from];
  const previous = text.charCodeAt(from - 1);
  const before = flank(previous);
  const after = flank(text.charCodeAt(to));
  if (marker === "~") return to - from <= 2 && (before === 0 || (before === 2 && after !== 0));
  const close = before === 0 || (before === 2 && after !== 0) || previous === 0x7e;
  if (marker === "*") return close;
  const next = text.charCodeAt(to);
  const open = after === 0 || (after === 2 && before !== 0) || next === 0x7e;
  return close && (after !== 0 || !open);
}

/** A quote marker and the space it takes after it. */
const QUOTE = / {0,3}> ?/y;

/** A line's quote markers, read one at a time so a long run of them costs its length. */
function quoted(line: string): string {
  QUOTE.lastIndex = 0;
  let end = 0;
  while (QUOTE.test(line)) end = QUOTE.lastIndex;
  return line.slice(0, end);
}

/** Past its quote markers, a line opening a list item within three columns of them: indent, number, the gap to its content. */
const ITEM = /^( {0,3})(?:[-*+]|(\d{1,9})[.)])([ \t]+)\S/;

/** A fence opening code at the reply's top level, in its first column: its run of backticks or tildes, and the rest of the line. */
const FENCE = /^(`{3,}|~{3,})(.*)$/;

/** HTML that opens a block a blank line does not end, where a fence line can be the block's text. */
const LONG_HTML = /<(?:!|\?|script|pre|style|textarea)/i;

/** What a line opens past its indent that ends a table, or that a table row cannot start with here. */
const NOT_ROW = /^(?:[>#<[]|[-*+][ \t]|\d{1,9}[.)][ \t]|`{3}|~{3})/;

/** A table's delimiter row. */
const DELIMITER_ROW = /^ {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;

/** A table row's cells, for a row holding no escape or code. */
const cells = (row: string): number => row.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").length;

/** Characters between a `[` and a `]` that may mean the `[` was code, HTML, a link's destination or title, or escaped, never a link's start. */
const NOT_LABEL = /[`<>\\"'()]/;

/**
 * The delimiter budget, line by line: called with each line's start and end
 * in order, it answers where the parsed part ends once a paragraph's
 * delimiters pass `MAX_DELIMITER_COST`, or `undefined` while they fit.
 *
 * A paragraph here runs from the last line the parser is sure to start a new
 * one at: after a blank line, at a top-level fence, and at a bullet or `1.`
 * item within three columns of its quote markers, or another number right
 * after an item it is a sibling of. Anywhere else a line may continue the
 * paragraph, so it counts as part of it. Code in a fence opened in the first
 * column costs nothing, unless the reply holds HTML that could hold the fence
 * line as its text.
 */
function delimiterBudget(text: string): (at: number, end: number) => number | undefined {
  // The paragraph: where it starts, the walks back so far, and the scans ahead (their count and summed starts).
  let start = 0;
  let back = 0;
  let ahead = 0;
  let aheadFrom = 0;
  const spent = (to: number): number => back + ahead * to - aheadFrom;
  // Past the budget, the parsed part ends at the line, or, in the paragraph's first line, where the scans ahead passed it.
  const over = (at: number, to: number): number =>
    at > start ? at : cutAt(text, Math.min(to, Math.floor((MAX_DELIMITER_COST - back + aheadFrom) / Math.max(ahead, 1))));
  // The `[`s that may start a link, the last character that may mean those before it were not one, and the last `]` that closed one.
  let labels: number[] = [];
  let unlabelled = -1;
  let labelled = -1;
  const restart = (at: number): void => {
    [start, back, ahead, aheadFrom, labels, unlabelled, labelled] = [at, 0, 0, 0, [], -1, -1];
  };
  const fences = !LONG_HTML.test(text);
  let fence: string | undefined;
  let item: { quote: string; content: number } | undefined;
  // A table's header: the first line of a paragraph holding a `|`, its indent and cells; then the indent its rows share.
  let fresh = true;
  let header: { indent: number; cells: number } | undefined;
  let table: number | undefined;
  return (at, end) => {
    const line = text.slice(at, end).replace(/\n$/, "");
    const first = fresh;
    fresh = false;
    if (fence !== undefined) {
      const close = /^ {0,3}(`+|~+)[ \t]*$/.exec(line)?.[1];
      if (close !== undefined && close[0] === fence[0] && close.length >= fence.length) [fence, fresh] = [undefined, true];
      restart(end);
      return undefined;
    }
    const opened = fences ? FENCE.exec(line) : null;
    if (opened?.[1] !== undefined && !(opened[1].startsWith("`") && opened[2]?.includes("`") === true)) {
      [fence, item, header, table] = [opened[1], undefined, undefined, undefined];
      restart(end);
      return undefined;
    }
    const indent = /^ */.exec(line)?.[0].length ?? 0;
    const opener = NOT_ROW.test(line.slice(indent));
    // A row of a table, or its delimiter row, holds only its own cells' text: the parser reads each cell on its own.
    if (table !== undefined && !(line.includes("|") && indent === table && !opener)) table = undefined;
    if (header !== undefined && !opener && indent === header.indent && line.includes("|") && DELIMITER_ROW.test(line) && cells(line) === header.cells) {
      table = indent;
    }
    header =
      first && indent <= 3 && !opener && line.includes("|") && /[^|\s]/.test(line) && !/[\\`]/.test(line)
        ? { indent, cells: cells(line) }
        : undefined;
    const quote = quoted(line);
    const listed = ITEM.exec(line.slice(quote.length));
    const [, inset = "", number, gap = " "] = listed ?? [];
    const opens = listed !== null && (number === undefined || number === "1" || (item?.quote === quote && inset.length < item.content));
    // A line of only whitespace past its quote markers ends the paragraph before it.
    const quiet = line.slice(quote.length).trim() === "";
    if (opens || quiet || table !== undefined) restart(at);
    if (quiet) [fresh, table] = [true, undefined];
    item = undefined;
    if (listed !== null && opens && !gap.includes("\t")) {
      // The item's content column past its quote markers; five spaces or more after the marker leave the content one past it.
      item = { quote, content: listed[0].length - 1 - (gap.length > 4 ? gap.length - 1 : 0) };
    }
    for (let from = at; from < end; ) {
      const char = text[from];
      if (char === "[") {
        // A `[` after a space, the line's start, a short run of marks, `!` or `(` after one, or a link label's `]`: where a link starts.
        let mark = from - 1;
        while (mark >= at && mark > from - 4 && "*_~!(".includes(text[mark] ?? "")) mark -= 1;
        if (mark < at || /\s/.test(text[mark] ?? "") || from - 1 === labelled) labels.push(from);
      } else if (NOT_LABEL.test(char ?? "")) unlabelled = from;
      if (char !== "*" && char !== "_" && char !== "~" && char !== "`" && char !== "]") {
        from += 1;
        continue;
      }
      if (spent(from) > MAX_DELIMITER_COST) return over(at, from);
      let to = from + 1;
      if (char !== "]") while (to < end && text[to] === char) to += 1;
      if (char === "`") {
        ahead += 1;
        aheadFrom += from;
      } else if (char === "]") {
        // A `]` walks back to the nearest link start; with none sure, to the paragraph's start.
        const label = labels.pop();
        if (label !== undefined && label > unlabelled) {
          back += from - label;
          labelled = from;
        } else back += from - start;
      } else if (closes(text, from, to)) back += from - start;
      if (spent(from) > MAX_DELIMITER_COST) return at > start ? at : from;
      from = to;
    }
    return spent(end) > MAX_DELIMITER_COST ? over(at, end) : undefined;
  };
}

/**
 * Where the plain rest of a reply starts: past `MAX_PARSED` characters, at
 * the first line whose container markers reach past `MAX_INDENT` columns, at
 * the first line that takes the reply's container changes past
 * `MAX_CHANGE_COST`, or where a paragraph's inline delimiters pass
 * `MAX_DELIMITER_COST` (`delimiterBudget`). A line repeating the previous
 * marked line's markers changes only those after the first (a list item after
 * a list item, a quote line after a quote line); any other line changes all
 * of its markers.
 */
function parsedPart(text: string): number {
  let cost = 0;
  let previous = "";
  const delimiters = delimiterBudget(text);
  for (let at = 0; at < text.length; ) {
    const newline = text.indexOf("\n", at);
    const end = newline === -1 ? text.length : newline + 1;
    if (end > MAX_PARSED) {
      // One line longer than the budget is cut where the budget ends, or where its delimiters spend theirs.
      return at > 0 ? at : (delimiters(0, cutAt(text, MAX_PARSED)) ?? cutAt(text, MAX_PARSED));
    }
    const spent = delimiters(at, end);
    if (spent !== undefined) return spent;
    const line = text.slice(at, end);
    MARKER.lastIndex = 0;
    let markers = 0;
    let prefix = "";
    for (let match = MARKER.exec(line); match !== null && markers < MAX_DEPTH; match = MARKER.exec(line)) {
      markers += 1;
      prefix += match[0];
    }
    // Markers this far in nest past MAX_DEPTH, which renders as text anyway, and every line inside costs the parser each level.
    if (markers > 0 && prefix.replace(/\t/g, "    ").length > MAX_INDENT) return at;
    if (markers > 0) {
      const changed = shape(prefix) === previous ? markers - 1 : markers;
      cost += changed * end;
      if (cost > MAX_CHANGE_COST) return at;
    }
    if (line.trim() !== "") previous = shape(prefix);
    at = end;
  }
  return text.length;
}

export function AgentProse(props: AgentProseProps): ReactNode {
  const level = proseLevel(props);
  // Element ids start with this, so two replies on one page never share one.
  const prefix = `agent-${useId().replace(/[^\w-]/g, "")}-`;
  const text = replyText(props);
  const cut = parsedPart(text);
  // Parsed again only when the text changes; React keeps every element whose place holds,
  // so a streamed token re-renders the reply without remounting what is already shown.
  const rendered = useMemo(() => {
    const rehypePlugins: Options["rehypePlugins"] = [
      () => (tree: TreeNode) => {
        const tidy: Tidy = { prefix, level, headings: [], tasks: 0 };
        tidyHtml(tree, tidy, false, false, false);
        rankHeadings(tidy);
      },
    ];
    return (
      <Markdown
        remarkPlugins={REMARK_PLUGINS}
        rehypePlugins={rehypePlugins}
        remarkRehypeOptions={{
          clobberPrefix: prefix,
          footnoteLabelTagName: level === undefined ? "p" : `h${String(level)}`,
          footnoteLabelProperties: { className: ["cds--visually-hidden"] },
        }}
        components={COMPONENTS}
      >
        {boundNesting(text.slice(0, cut))}
      </Markdown>
    );
  }, [text, cut, prefix, level]);
  return (
    <div data-cf="agent-prose">
      {rendered}
      {cut < text.length && <PlainRest text={text.slice(cut)} />}
    </div>
  );
}
