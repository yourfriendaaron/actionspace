/**
 * Agent disclosure (`DSN-13`), a thin platform layer over Carbon for AI's
 * `AILabel` and `AILabelContent`, which supply the popover, focus handling and
 * AI visual treatment.
 *
 * - The label is the statement of what the agent did; its popover holds the
 *   reasoning and, below it, the audit record (`AUD-07`): a copy link for the
 *   whole id, never the id itself (`DSN-07`), and the record link beside it when
 *   the app configures a console base. The copy link says whether the copy
 *   happened, since the id is not on screen to fall back on.
 * - No colour is named: `AILabel` applies Carbon's `ai.*` tokens, so agent
 *   authorship never reads as a warning in any theme.
 * - The reasoning's title is a paragraph, not a heading: a package cannot know the outline.
 * - No `"use client"`: that is one framework's spelling; the app draws the boundary.
 */

import { useLayoutEffect, useRef, type ReactNode, type RefObject } from "react";
import { AILabel, AILabelContent, Link, ListItem, Stack, UnorderedList, usePrefix } from "@carbon/react";
import { auditRecordUrl } from "./audit-link.js";
import { useCopyOutcome, type CopyOutcome } from "./copy-outcome.js";
import { DesignSystemRefusal, refuseEscapeHatches } from "./refusals.js";

/** `styles.scss`'s hook for holding the chip to its container's width. */
const LABEL_CLASS = "as-ds-agent-label";

/** What the popover opens onto: the reasoning, then the audit record. */
export interface AgentReasoning {
  /** Why it was decided: what was read, which rule applied, what was not read. */
  reason: string;
  /** The request's correlation id (`AUD-07`), copied whole and never displayed. */
  correlationId: string;
  /** The console's base URL, validated by `auditRecordUrl`; adds the record link beside the copy link. */
  auditConsoleUrl?: string;
  /**
   * The web pages the reason rests on, listed after it as links. Only `http` and
   * `https` links render; any other scheme or an unparsable URL is dropped. Absent
   * or empty, the popover is as it is without them.
   */
  sources?: readonly AgentSource[];
}

/** One page a reason rests on: its title as text, never markup, and its address. */
export interface AgentSource {
  title: string;
  url: string;
}

export interface AgentLabelProps {
  /** The word the reader meets; defaults to Carbon's "AI". */
  text?: string;
  /** Opens the label onto its reasoning; absent, the label explains nothing. */
  disclosure?: AgentReasoning;
}

/** A source ready to render: the parsed address and the host without `www.`. */
interface SafeSource {
  title: string;
  href: string;
  host: string;
}

/**
 * The sources that may render as links: `http` and `https` only, so a
 * `javascript:` or `data:` address never reaches an `href`, and an unparsable
 * URL is dropped. A blank title falls back to the host. Package-internal.
 */
export function safeSources(
  sources: readonly AgentSource[] | undefined,
): SafeSource[] {
  const safe: SafeSource[] = [];
  for (const source of sources ?? []) {
    if (typeof source?.url !== "string") continue;
    let parsed: URL;
    try {
      parsed = new URL(source.url);
    } catch {
      continue;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
    const host = parsed.hostname.replace(/^www\./, "");
    const title = typeof source.title === "string" ? source.title.trim() : "";
    safe.push({ title: title === "" ? host : title, href: parsed.href, host });
  }
  return safe;
}

/** The sources as Carbon links, the host beside each title. */
function Sources({ sources }: { sources: readonly SafeSource[] }): ReactNode {
  return (
    <div data-cf="agent-sources">
      <p data-cf="agent-sources-title">Sources</p>
      <UnorderedList nested={false}>
        {sources.map((source, index) => (
          <ListItem key={`${source.href}#${String(index)}`}>
            <Link
              size="sm"
              href={source.href}
              target="_blank"
              rel="noopener noreferrer"
            >
              {source.title}
            </Link>{" "}
            {/* Isolated left to right, so no control in the title reorders the address. */}
            <span data-cf="agent-source-host" dir="ltr">{source.host}</span>
          </ListItem>
        ))}
      </UnorderedList>
    </div>
  );
}

/** Refuse copy that renders as nothing; types are erased on a spread. */
function requireNonBlank(component: string, prop: string, value: unknown, why: string): void {
  if (typeof value !== "string" || value.trim() === "") {
    throw new DesignSystemRefusal(
      `<${component} ${prop}={…}> requires a non-empty string. ${why}`,
    );
  }
}

/**
 * Refuse a popover that renders empty in part, or is not the reasoning object
 * at all: a blank reason leaves an empty paragraph, a blank id copies nothing.
 * Types are erased on a spread.
 */
function refuseUnusable(component: string, reasoning: unknown): void {
  if (typeof reasoning !== "object" || reasoning === null) {
    throw new DesignSystemRefusal(
      `<${component} disclosure={…}> requires the reasoning object. ` +
        "DSN-13: the popover opens onto why it was decided and its audit record, and any other value renders nothing.",
    );
  }
  const { reason, correlationId, sources } = reasoning as AgentReasoning;
  requireNonBlank(
    component,
    "reason",
    reason,
    "DSN-13: the popover opens onto WHY it was decided, and an empty paragraph " +
      'under "Why" reads as an answer the agent refused to give.',
  );
  requireNonBlank(
    component,
    "correlationId",
    correlationId,
    "DSN-13: the reasoning opens onto the audit record, and an empty id " +
      "copies nothing and names no record.",
  );
  if (sources !== undefined && !Array.isArray(sources)) {
    throw new DesignSystemRefusal(
      `<${component} sources={…}> requires a list of sources. ` +
        "DSN-13: the pages a reason rests on are a list, and any other value renders nothing readable.",
    );
  }
}

/** The copy link's wording by outcome, its only report to the reader. */
const AUDIT_COPY_WORDING: Record<CopyOutcome, string> = {
  idle: "Copy audit id",
  copied: "Audit id copied",
  failed: "Copy failed",
};

/**
 * The audit record's row: a small link that copies the whole id, and the
 * console's record link beside it. Carbon's `Link` as a `button`, because it
 * acts in place and navigates nowhere (`styles.scss` resets the button's face);
 * its wording reports the copy, or its failure, in a polite live region, since
 * the id is not on screen to confirm it by eye.
 */
function AuditRecord({ correlationId, auditConsoleUrl }: AgentReasoning): ReactNode {
  const copy = useCopyOutcome(correlationId);
  // Built before the markup, so an untrusted base refuses the render.
  const href =
    auditConsoleUrl === undefined ? undefined : auditRecordUrl(auditConsoleUrl, correlationId);

  return (
    <div data-cf="agent-audit-record">
      <Stack orientation="horizontal" gap={5}>
        <Link
          as="button"
          type="button"
          size="sm"
          className="as-ds-audit-copy"
          data-cf="agent-audit-copy"
          aria-live="polite"
          onClick={copy.copy}
          onBlur={copy.reset}
        >
          {AUDIT_COPY_WORDING[copy.outcome]}
        </Link>
        {href === undefined ? null : (
          <Link size="sm" data-cf="agent-audit-link" href={href}>
            Open the audit record
          </Link>
        )}
      </Stack>
    </div>
  );
}

/**
 * The popover's gap to the badge and to the viewport's edge: Carbon's 10px
 * popover offset and its 1px border, then a 16px margin, rounded up.
 */
const POPOVER_CLEARANCE_PX = 32;

/** The members of the popover's elements and window the measure reads, typed without the DOM library. */
interface PopoverNode {
  closest(selector: string): PopoverNode | null;
  querySelector(selector: string): PopoverNode | null;
  getBoundingClientRect(): { top: number; bottom: number };
  getAttribute(name: string): string | null;
  style: { setProperty(name: string, value: string): void };
  ownerDocument: { defaultView: PopoverView | null };
}

interface PopoverView {
  innerHeight: number;
  visualViewport?: { height: number } | null;
  ResizeObserver?: new (report: () => void) => { observe(node: PopoverNode): void; disconnect(): void };
  MutationObserver?: new (report: () => void) => {
    observe(node: PopoverNode, options: { attributes: boolean; attributeFilter: string[] }): void;
    disconnect(): void;
  };
  addEventListener(type: string, listener: () => void, options?: object): void;
  removeEventListener(type: string, listener: () => void, options?: object): void;
}

/**
 * Holds the open popover to the room beside its badge (`DSN-21`): the larger
 * of the room below and above it, less the clearance, written to
 * `--as-ds-agent-popover-room` on the popover's content, which `styles.scss`
 * caps its height to and scrolls within. The badge's own placement prefers
 * below, so the cap is the room below whenever that is the larger; where the
 * badge sits low on the screen, the cap lets Carbon's alignment open it above
 * instead of squeezing it under. Measured only while the popover is open
 * (its badge's `aria-expanded="true"`): once on opening, then when it
 * resizes and when the page scrolls or resizes. A closed popover listens to
 * nothing but its badge's `aria-expanded`, so a page of labels costs no
 * work on a scroll.
 */
function usePopoverRoom(body: RefObject<HTMLDivElement | null>): void {
  const prefix = usePrefix();
  useLayoutEffect(() => {
    const node = body.current as PopoverNode | null;
    const content = node?.closest(`.${prefix}--toggletip-content`);
    const badge = node?.closest(`.${prefix}--ai-label`)?.querySelector(`.${prefix}--toggletip-button`);
    if (content == null || badge == null) return undefined;
    const view = content.ownerDocument.defaultView;
    if (view === null) return undefined;
    const measure = (): void => {
      const { top, bottom } = badge.getBoundingClientRect();
      const height = view.visualViewport?.height ?? view.innerHeight;
      const room = Math.max(height - bottom, top) - POPOVER_CLEARANCE_PX;
      content.style.setProperty("--as-ds-agent-popover-room", `${String(Math.max(Math.floor(room), 0))}px`);
    };
    const resized = typeof view.ResizeObserver === "function" ? new view.ResizeObserver(measure) : null;
    let following = false;
    const unfollow = (): void => {
      if (!following) return;
      following = false;
      resized?.disconnect();
      view.removeEventListener("resize", measure);
      view.removeEventListener("scroll", measure, { capture: true });
    };
    const track = (): void => {
      if (badge.getAttribute("aria-expanded") !== "true") {
        unfollow();
        return;
      }
      if (following) return;
      following = true;
      measure();
      resized?.observe(content);
      view.addEventListener("resize", measure);
      view.addEventListener("scroll", measure, { capture: true, passive: true });
    };
    track();
    const expanded = typeof view.MutationObserver === "function" ? new view.MutationObserver(track) : null;
    expanded?.observe(badge, { attributes: true, attributeFilter: ["aria-expanded"] });
    return () => {
      expanded?.disconnect();
      unfollow();
    };
  }, [body, prefix]);
}

/**
 * The popover: why, the sources, then the audit record. Never what was decided; the label
 * says that. Package-internal, not an export: the stories open it on a bare
 * `AILabel` for the pixel check.
 */
export function Reasoning(props: AgentReasoning): ReactNode {
  const sources = safeSources(props.sources);
  const body = useRef<HTMLDivElement>(null);
  usePopoverRoom(body);
  return (
    <AILabelContent>
      <div ref={body} data-cf="agent-disclosure-body" role="group" aria-label="Why this was decided">
        <Stack gap={4}>
          <div data-cf="agent-reasoning">
            <p data-cf="agent-reasoning-title">Why</p>
            <p data-cf="agent-reasoning-body">{props.reason}</p>
          </div>
          {sources.length === 0 ? null : <Sources sources={sources} />}
          <AuditRecord {...props} />
        </Stack>
      </div>
    </AILabelContent>
  );
}

/**
 * The indicator, alone or opening onto its reasoning. Custom `text` renders
 * beside the "AI" chip, since a phrase inside the fixed badge overflows it; the
 * inline chip it renders in sizes to that text (`styles.scss`).
 */
export function AgentLabel(props: AgentLabelProps): ReactNode {
  refuseEscapeHatches("AgentLabel", props);
  const { text = "AI", disclosure } = props;
  // After the default, so `undefined` keeps Carbon's word and only a given
  // blank is refused: it would render an empty chip beside the badge.
  requireNonBlank(
    "AgentLabel",
    "text",
    text,
    "DSN-13: the word beside the badge names the author, and a blank one " +
      "renders a chip that says nothing.",
  );
  if (disclosure !== undefined) refuseUnusable("AgentLabel", disclosure);
  const popover = disclosure === undefined ? null : <Reasoning {...disclosure} />;

  // The bare badge, not an "AI" chip with "AI" beside it.
  if (text === "AI") {
    return (
      <AILabel className={LABEL_CLASS} data-cf="agent-label" size="sm" autoAlign>
        {popover}
      </AILabel>
    );
  }

  return (
    <AILabel
      className={LABEL_CLASS}
      data-cf="agent-label"
      aiText="AI"
      textLabel={text}
      kind="inline"
      size="sm"
      autoAlign
    >
      {popover}
    </AILabel>
  );
}

export interface AgentDisclosureProps extends AgentReasoning {
  /** What was decided, in the reader's language and not the system's; the label's own text. */
  decision: string;
  /** The chip's word, where "AI" is too blunt to be useful. */
  text?: string;
}

/**
 * The label that must explain itself: the decision on the surface, opening onto
 * the reasoning and the audit record (`DSN-13`). `textLabel` carries the
 * decision; `kind="inline"` sizes the chip to it.
 */
export function AgentDisclosure(props: AgentDisclosureProps): ReactNode {
  refuseEscapeHatches("AgentDisclosure", props);
  const { decision, reason, correlationId, auditConsoleUrl, sources, text = "AI" } = props;
  requireNonBlank(
    "AgentDisclosure",
    "decision",
    decision,
    "DSN-13: the decision is the label's own text, and a blank one renders a " +
      "chip that reads as nothing.",
  );
  requireNonBlank(
    "AgentDisclosure",
    "text",
    text,
    "DSN-13: the badge's word names the author, and a blank badge reads as nothing.",
  );
  const reasoning: AgentReasoning = {
    reason,
    correlationId,
    ...(auditConsoleUrl === undefined ? {} : { auditConsoleUrl }),
    ...(sources === undefined ? {} : { sources }),
  };
  refuseUnusable("AgentDisclosure", reasoning);

  return (
    <AILabel
      className={LABEL_CLASS}
      data-cf="agent-disclosure"
      aiText={text}
      textLabel={decision}
      kind="inline"
      size="sm"
      autoAlign
    >
      <Reasoning {...reasoning} />
    </AILabel>
  );
}
