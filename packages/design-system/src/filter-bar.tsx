/**
 * `FilterBar`: the controls that narrow what a page shows, in one row, with
 * the filters applied read back under them as removable tags. Carbon's
 * filtering pattern names the parts (a dropdown or multiselect per category,
 * an indicator of what is applied, a way to clear one category and all of
 * them) and ships no bar that lays them out, so this composes them from
 * `DismissibleTag` and `Button` on Carbon's tokens (`DSN-14`).
 *
 * - The controls are the page's: Carbon's `Dropdown`, `MultiSelect` or
 *   `DatePicker` at one size, passed as `children`. The page owns their
 *   state and asks its data source again when they change; the bar filters
 *   nothing itself (`DSN-10`).
 * - `summary` sits at the row's right end, the page's count of what the
 *   filters leave ("214 invoices"), in the quiet label type.
 * - Each applied filter is one removable tag that reads as a sentence
 *   ("Region: EMEA, Americas"), Carbon's `md` so its close button is a 24px
 *   target, so what narrows the page is visible without
 *   opening a control; "Clear filters" after them returns every category to
 *   its start. With nothing applied the row is not drawn, so the page does
 *   not keep an empty band.
 * - Below Carbon's `md` breakpoint the controls fold behind one "Filters"
 *   button that says how many filters are applied, and the count and the
 *   tags stay in view, so the key numbers are not pushed below the fold.
 *   The controls open and close under it through `Collapse` on their own
 *   row, hidden but still mounted while folded; the fields wrapper carries
 *   `data-open` while they show.
 *   Above it the row wraps rather than scrolling the page
 *   (`DSN-21`).
 */

import { useId, useState, type ReactNode } from "react";
import { Button, DismissibleTag } from "@carbon/react";

import { useBelowMd } from "./app/breakpoints.js";
import { Collapse } from "./collapse.js";
import { DesignSystemRefusal, refuseEscapeHatches } from "./refusals.js";

/** One filter in force, as its removable tag reads it. */
export interface AppliedFilter {
  /** Stable per category, for React. */
  id: string;
  /** The filter as a sentence: "Region: EMEA, Americas". */
  label: string;
  /** Returns the category to its start. */
  onRemove: () => void;
}

export interface FilterBarProps {
  /** The page's filter controls, in one row at one size. */
  children: ReactNode;
  /** What the controls are, for a screen reader: "Invoice filters". */
  label: string;
  /** The filters in force, one tag each. */
  applied?: readonly AppliedFilter[];
  /** Returns every category to its start; required once a filter is applied. */
  onClearAll?: () => void;
  /** At the row's right end: how much the filters leave. */
  summary?: ReactNode;
}

/** A page's filter controls, and the filters in force as removable tags. */
export function FilterBar(props: FilterBarProps): ReactNode {
  refuseEscapeHatches("FilterBar", props);
  const { children, label, applied = [], onClearAll, summary } = props;
  if (applied.length > 0 && onClearAll === undefined) {
    throw new DesignSystemRefusal(
      "<FilterBar> was given applied filters and no `onClearAll`. Carbon's filtering pattern clears every " +
        "category at once: pass the handler that returns them to their start.",
    );
  }
  const fieldsId = useId();
  const [open, setOpen] = useState(false);
  // Only a phone folds the controls; a wider screen shows them whatever the button last said.
  const folded = useBelowMd() && !open;
  return (
    <div className="as-ds-filter-bar" role="group" aria-label={label} data-cf="filter-bar">
      <div className="as-ds-filter-bar__controls">
        <div className="as-ds-filter-bar__toggle">
          <Button
            kind="tertiary"
            size="sm"
            aria-expanded={open}
            aria-controls={fieldsId}
            onClick={() => {
              setOpen(!open);
            }}
          >
            {applied.length === 0 ? "Filters" : `Filters (${String(applied.length)})`}
          </Button>
        </div>
        <div className="as-ds-filter-bar__fields" data-open={folded ? undefined : ""}>
          <Collapse id={fieldsId} open={!folded}>
            {children}
          </Collapse>
        </div>
        {summary === undefined ? null : (
          <div className="as-ds-filter-bar__summary cds--type-label-01 as-ds-quiet" role="status">
            {summary}
          </div>
        )}
      </div>
      {applied.length === 0 ? null : (
        <div className="as-ds-filter-bar__applied" data-cf="applied-filters">
          {applied.map((filter) => (
            <DismissibleTag
              key={filter.id}
              size="md"
              type="gray"
              text={filter.label}
              title={`Remove ${filter.label}`}
              dismissTooltipLabel={`Remove ${filter.label}`}
              onClose={() => {
                filter.onRemove();
              }}
            />
          ))}
          <Button kind="ghost" size="sm" onClick={onClearAll}>
            Clear filters
          </Button>
        </div>
      )}
    </div>
  );
}
