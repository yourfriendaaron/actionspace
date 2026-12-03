/**
 * A machine identifier in the one shape `DSN-07` permits: truncated AND copyable.
 * The middle is elided (prefix names the minting system, suffix matches a log
 * line); the copy always writes the whole `value` and reports a refused write
 * rather than reading "Copied"; a `route` links to the audit console (`AUD-12`)
 * via `auditRecordUrl`, the one trust boundary for console links. `elide` stays
 * private so no app renders an id without the copy affordance.
 */

import type { ReactNode } from "react";
import { CopyButton, Stack } from "@carbon/react";
import { auditRecordUrl } from "./audit-link.js";
import { useCopyOutcome, type CopyOutcome } from "./copy-outcome.js";
import { DesignSystemRefusal, oneOf, refuseEscapeHatches } from "./refusals.js";

/** Characters kept at each end: enough to match a log line by eye. */
const DEFAULT_EDGE = 10;

/** The two display modes, as a closed set so a third is a design decision. */
export const DIAGNOSTIC_DISPLAY_MODES = ["elided", "full"] as const;

/** How the id is displayed; the copy is always the whole `value`. */
export type DiagnosticBehaviour =
  /** The default: the middle gives way, both ends kept. */
  | {
      mode: "elided";
      /** Characters kept at each end. Defaults to `DEFAULT_EDGE` (10). */
      edge?: number;
    }
  /** The whole value, for a short id; a deliberate choice, never a default. */
  | { mode: "full" };

/** Where the record this id names can be read; absent when no console is deployed. */
export interface DiagnosticRoute {
  /** Console origin, optionally a mount path. Validated by `auditRecordUrl`. */
  auditConsoleBaseUrl: string;
}

/** The platform's configuration of one diagnostic surface. */
export interface DiagnosticIdentifierConfig {
  /** What the id names ("correlation id"); builds the accessible name, never the id. */
  label: string;
  /** The audit-console side, when a console is deployed for this surface. */
  route?: DiagnosticRoute;
  /** How the identifier is displayed. The copy is the whole value either way. */
  behaviour: DiagnosticBehaviour;
}

export interface DiagnosticIdentifierProps {
  /** The whole identifier; never rendered as prose or put in an accessible name. */
  value: string;
  config: DiagnosticIdentifierConfig;
}

/** Elide the middle; a value no longer than the elided form is shown whole. */
function elide(value: string, edge: number): string {
  if (value.length <= edge * 2 + 1) return value;
  return `${value.slice(0, edge)}…${value.slice(-edge)}`;
}

function isUsableEdge(edge: unknown): edge is number {
  return typeof edge === "number" && Number.isInteger(edge) && edge >= 1;
}

/**
 * The feedback word Carbon's `CopyButton` swaps in after the click, by outcome:
 * a refused write must not read as a copy that happened.
 */
export const COPY_FEEDBACK: Record<CopyOutcome, string> = {
  idle: "Copied",
  copied: "Copied",
  failed: "Copy failed",
};

/**
 * The copy control. Carbon's `CopyButton` feedback is unconditional, so the
 * word comes from the write's outcome and a refused clipboard reads "Copy
 * failed" rather than "Copied". Package-internal, not an export.
 *
 * The button carries the whole value as `data-cf-value`: on a page rendered to
 * a string and never hydrated, `diagnostic-copy.ts` copies it from there.
 *
 * `kind="ghost"` is explicit: a `CopyButton` with no kind renders as a primary
 * button, a blue fill under a dark icon, on any Carbon from 1.118 on.
 */
export function CopyControl({ value, label }: { value: string; label: string }): ReactNode {
  const copy = useCopyOutcome(value);
  return (
    <CopyButton
      kind="ghost"
      data-cf="diagnostic-copy"
      // The whole id in the server markup, so `diagnostic-copy.ts` can copy it
      // on a page React never hydrates. Not readable text (`DSN-07`).
      data-cf-value={value}
      iconDescription={`Copy ${label}`}
      feedback={COPY_FEEDBACK[copy.outcome]}
      onClick={copy.copy}
      onBlur={copy.reset}
    />
  );
}

/** Refuse an empty value or label; a `config` from JSON arrives with types off. */
function refuseUnusable(value: unknown, config: unknown): void {
  if (typeof value !== "string" || value.trim() === "") {
    throw new DesignSystemRefusal(
      `<DiagnosticIdentifier value={…}> requires a non-empty \`value\`. ` +
        `DSN-07: a diagnostic surface exists so a reader can quote the whole ` +
        `identifier, and an empty one cannot be quoted.`,
    );
  }

  const shape = config as { label?: unknown } | undefined;
  if (typeof shape?.label !== "string" || shape.label.trim() === "") {
    throw new DesignSystemRefusal(
      `<DiagnosticIdentifier config.label={…}> requires a non-empty \`label\`. ` +
        `DSN-07: the copy control's accessible name is built from it, and that ` +
        `name must be static text rather than the identifier itself.`,
    );
  }
}

export function DiagnosticIdentifier(props: DiagnosticIdentifierProps): ReactNode {
  refuseEscapeHatches("DiagnosticIdentifier", props);

  const { value, config } = props;

  // `oneOf` first, so an unknown mode fails rather than defaulting.
  const mode = oneOf(
    "DiagnosticIdentifier",
    "config.behaviour.mode",
    DIAGNOSTIC_DISPLAY_MODES,
    (config as { behaviour?: { mode?: unknown } } | undefined)?.behaviour?.mode,
  );

  refuseUnusable(value, config);

  const behaviour = (config as { behaviour: DiagnosticBehaviour }).behaviour;
  const edge = (behaviour as { edge?: unknown }).edge;
  if (mode === "elided" && edge !== undefined && !isUsableEdge(edge)) {
    throw new DesignSystemRefusal(
      `<DiagnosticIdentifier config.behaviour.edge={…}> takes a whole number of ` +
        `characters, at least 1. Received ${JSON.stringify(edge)}. DSN-07: the ` +
        `edge is how much of the identifier's two ends the reader keeps.`,
    );
  }

  const label = (config as { label: string }).label;
  const route: unknown = (config as { route?: unknown }).route;
  if (
    route !== undefined &&
    (typeof route !== "object" ||
      route === null ||
      typeof (route as { auditConsoleBaseUrl?: unknown }).auditConsoleBaseUrl !== "string")
  ) {
    throw new DesignSystemRefusal(
      `<DiagnosticIdentifier config.route={…}> requires an object with a string \`auditConsoleBaseUrl\`. ` +
        `AUD-12: the route is the console record the id names, and any other value names no record.`,
    );
  }
  const auditRoute = route as DiagnosticRoute | undefined;
  const shown = mode === "full" ? value : elide(value, isUsableEdge(edge) ? edge : DEFAULT_EDGE);

  // The block wrapper is the row's container, so the horizontal `Stack` inside it
  // stays an inline grid sized to its content. Placed directly in a grid or flex
  // parent (a vertical `Stack`, a `Tile` column), the `Stack` would be stretched
  // to the parent's width and its columns would share the slack, setting the copy
  // control apart from the id it copies. Structure, not a style (`DSN-01`). The
  // `Stack`'s class is `styles.scss`'s hook for centring the id on the control.
  return (
    <div data-cf="diagnostic-row">
      <Stack className="as-ds-diagnostic-identifier" orientation="horizontal" gap={3}>
        <code data-cf="diagnostic-identifier">{shown}</code>
        {/* Built from the label, never the id (`DSN-07`). */}
        <CopyControl value={value} label={label} />
        {auditRoute === undefined ? null : (
          <a data-cf="diagnostic-audit-link" href={auditRecordUrl(auditRoute.auditConsoleBaseUrl, value)}>
            Open the audit record
          </a>
        )}
      </Stack>
    </div>
  );
}
