/**
 * `DiffView`: the before and after of what an agent will change, as a line
 * diff (`diffLines`, `src/diff.ts`). Carbon ships no diff.
 *
 * - **Summary first.** "3 lines added, 1 removed", or "No changes", so the
 *   size of the change is read before its lines.
 * - **Never colour alone.** Each changed line carries a visible `+` or `-`
 *   and, for a screen reader, "Added:" or "Removed:" before its text; the
 *   tint is the support colours' (`styles.scss`), in every theme.
 * - **Context.** An unchanged run longer than twice `context` keeps
 *   `context` lines beside each change and folds the rest behind a "Show N
 *   unchanged lines" button; pressing it shows them and moves focus to the
 *   first (`DSN-24`).
 * - **Wraps.** A long line wraps, anywhere if it must, so the view never
 *   scrolls sideways (`DSN-21`). Every line is a text node (`DSN-27`).
 */

import { Button } from "@carbon/react";
import { useId, useState, type ReactNode } from "react";

import { diffLines, type DiffLine } from "./diff.js";
import { useFocusOnceRendered } from "./focus.js";
import { DesignSystemRefusal, refuseEscapeHatches } from "./refusals.js";

/** Unchanged lines kept beside a change when no `context` is given. */
export const DIFF_CONTEXT_LINES = 3;

export interface DiffViewProps {
  /** The text as it stands. */
  before: string;
  /** The text as the agent will leave it. */
  after: string;
  /** What changes, as a person names it: "Event description". */
  label: string;
  /** Unchanged lines kept around a change; the rest fold. */
  context?: number;
}

const plural = (count: number, one: string, many: string): string =>
  `${String(count)} ${count === 1 ? one : many}`;

/** The summary line: what was added and removed, or "No changes". */
function summary(diff: readonly DiffLine[]): string {
  const add = diff.filter((line) => line.kind === "added").length;
  const remove = diff.filter((line) => line.kind === "removed").length;
  if (add === 0 && remove === 0) return "No changes";
  if (remove === 0) return `${plural(add, "line", "lines")} added`;
  if (add === 0) return `${plural(remove, "line", "lines")} removed`;
  return `${plural(add, "line", "lines")} added, ${String(remove)} removed`;
}

/** A shown line, or a fold standing for the unchanged lines `from` to `to` (exclusive). */
type Row = { line: DiffLine; index: number } | { fold: number; to: number };

function rows(diff: readonly DiffLine[], context: number, open: ReadonlySet<number>): Row[] {
  const out: Row[] = [];
  let index = 0;
  while (index < diff.length) {
    const line = diff[index] as DiffLine;
    if (line.kind !== "same") {
      out.push({ line, index });
      index += 1;
      continue;
    }
    let end = index;
    while (end < diff.length && diff[end]?.kind === "same") end += 1;
    const keepStart = index > 0 ? context : 0;
    const keepEnd = end < diff.length ? context : 0;
    const from = index + keepStart;
    const to = end - keepEnd;
    const folds = end - index > 2 * context && to > from && !open.has(from);
    for (let at = index; at < end; at += 1) {
      if (folds && at === from) out.push({ fold: from, to });
      if (folds && at >= from && at < to) continue;
      out.push({ line: diff[at] as DiffLine, index: at });
    }
    index = end;
  }
  return out;
}

const SIGN: Record<DiffLine["kind"], string> = { same: " ", added: "+", removed: "-" };
const SPOKEN: Record<DiffLine["kind"], string> = { same: "", added: "Added: ", removed: "Removed: " };

function requireText(prop: string, value: unknown): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new DesignSystemRefusal(`<DiffView ${prop}> takes a non-empty string: it names what changes. Received ${JSON.stringify(value)}.`);
  }
  return value;
}

export function DiffView(props: DiffViewProps): ReactNode {
  refuseEscapeHatches("DiffView", props);
  const label = requireText("label", props.label);
  const context = props.context ?? DIFF_CONTEXT_LINES;
  if (!Number.isInteger(context) || context < 0) {
    throw new DesignSystemRefusal(`<DiffView context> takes a whole number of lines, zero or more. Received ${JSON.stringify(context)}.`);
  }
  const labelId = useId();
  const [open, setOpen] = useState<ReadonlySet<number>>(() => new Set());
  const [opened, setOpened] = useState<number | undefined>(undefined);
  const { ref: openedRef, request } = useFocusOnceRendered<HTMLDivElement>();

  const diff = diffLines(String(props.before), String(props.after));
  return (
    <div className="as-ds-diff" data-cf="diff-view" role="group" aria-labelledby={labelId}>
      <div className="as-ds-diff__header">
        <p id={labelId} className="as-ds-diff__label">
          {label}
        </p>
        <p className="as-ds-diff__summary" data-cf="diff-summary">
          {summary(diff)}
        </p>
      </div>
      <div className="as-ds-diff__lines">
        {rows(diff, context, open).map((row) =>
          "fold" in row ? (
            <div key={`fold-${String(row.fold)}`} className="as-ds-diff__fold">
              <Button
                kind="ghost"
                size="sm"
                onClick={() => {
                  setOpen((was) => new Set([...was, row.fold]));
                  setOpened(row.fold);
                  request();
                }}
              >
                {`Show ${plural(row.to - row.fold, "unchanged line", "unchanged lines")}`}
              </Button>
            </div>
          ) : (
            <div
              key={`line-${String(row.index)}`}
              className={`as-ds-diff__line as-ds-diff__line--${row.line.kind}`}
              data-kind={row.line.kind}
              {...(row.index === opened ? { ref: openedRef, tabIndex: -1 } : {})}
            >
              <span className="as-ds-diff__sign" aria-hidden="true">
                {SIGN[row.line.kind]}
              </span>
              {row.line.kind === "same" ? null : <span className="cds--visually-hidden">{SPOKEN[row.line.kind]}</span>}
              <span className="as-ds-diff__text">{row.line.text}</span>
            </div>
          ),
        )}
      </div>
    </div>
  );
}
