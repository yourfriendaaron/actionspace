/**
 * "What this counts": the Carbon `Toggletip` beside a metric's label that
 * `StatTile` and `MetricChart` share. It holds what the number means, who owns
 * that meaning and its version, whether it counts only what the reader may see,
 * and when it was true.
 *
 * - The one place a metric's freshness shows: `DSN-15` lets a mechanic appear
 *   in a tooltip and nowhere else on the page.
 * - "As of" is the result's `as_of` read in the user's stored zone
 *   (`DSN-26`): the `timeZone` prop, else the `ZoneProvider`'s, and never the
 *   browser's, so two readers in two zones each read their own clock.
 * - The visibility line never says whether rows were left out: that would tell
 *   a narrow reader hidden records exist.
 * - It formats the result's own fields and computes nothing (`DSN-10`).
 */

import type { ReactNode } from "react";
import { Link, Stack, Toggletip, ToggletipButton, ToggletipContent } from "@carbon/react";
import { Information } from "@carbon/react/icons/index.js";
import type { MetricResult } from "@yourfriendaaron/capability";
import { formatInZone, useZoneOr } from "./zone.js";

/** The toggletip's control name, which a screen reader announces. */
export const METRIC_PROVENANCE_LABEL = "What this counts";

export interface MetricProvenanceProps {
  result: MetricResult;
  /** The user's stored IANA zone, which "As of" is read in; the `ZoneProvider`'s where none is given. */
  timeZone?: string | undefined;
  /** A BCP 47 tag for the date; defaults to the reader's. */
  locale?: string | undefined;
}

/** The toggletip's lines, in the order the reader reads them. */
export function provenanceLines(
  result: MetricResult,
  timeZone: string,
  locale?: string,
): { definition: string; owner: string; counts: string; asOf: string } {
  const { definition, unit, visibility, as_of } = result;
  const when = formatInZone(new Date(as_of), {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone,
    ...(locale === undefined ? {} : { locale }),
  });
  return {
    definition: definition.text,
    owner: `Owned by ${definition.owner}, version ${String(definition.version)}`,
    counts:
      unit.trim() === ""
        ? visibility === "asker"
          ? "Counts only the records you can see"
          : "Counts every record"
        : visibility === "asker"
          ? `Counts the ${unit} you can see`
          : `Counts all ${unit}`,
    asOf: `As of ${when}`,
  };
}

/** The "What this counts" toggletip for one metric result. */
export function MetricProvenance(props: MetricProvenanceProps): ReactNode {
  const timeZone = useZoneOr("MetricProvenance", props.timeZone);
  const lines = provenanceLines(props.result, timeZone, props.locale);
  return (
    <Toggletip align="bottom" autoAlign data-cf="metric-provenance">
      <ToggletipButton label={METRIC_PROVENANCE_LABEL}>
        <Information />
      </ToggletipButton>
      <ToggletipContent>
        <p>{lines.definition}</p>
        <p>{lines.owner}</p>
        <p>{lines.counts}</p>
        <p>{lines.asOf}</p>
      </ToggletipContent>
    </Toggletip>
  );
}

/**
 * A metric's label with its toggletip beside it; with `href`, the label is a
 * Carbon `Link` to the records behind the number. The row is a block holding an
 * inline `Stack`, so the toggletip sits at the label's end in any container
 * rather than at the far edge of a stretched grid.
 */
export function MetricLabel(
  props: MetricProvenanceProps & { type: "label-01" | "heading-compact-02"; href?: string | undefined },
): ReactNode {
  return (
    <div data-cf="metric-label">
      <Stack orientation="horizontal" gap={2}>
        {props.href === undefined ? (
          <p className={`cds--type-${props.type}`}>{props.result.label}</p>
        ) : (
          <Link href={props.href} size={props.type === "label-01" ? "sm" : "md"}>{props.result.label}</Link>
        )}
        <MetricProvenance result={props.result} timeZone={props.timeZone} locale={props.locale} />
      </Stack>
    </div>
  );
}
