/**
 * The calendar's loading state, shared by the `Calendar` and the placeholder
 * its split chunk draws first (`../lazy/calendar.tsx`), so neither imports
 * FullCalendar for it. The grid's skeleton takes the shape of the view it
 * stands for: one block for the month, the year and the agenda, sized by its
 * `data-view`, or a time grid's header and one 24 px row per half hour shown
 * (`DSN-22`). It shows only once a wait has run
 * `LOADING_DELAY_MS`, so a quick read flashes nothing; until then it holds its
 * place unseen. Waits that follow one another (the chunk, then the events)
 * count as one, so a skeleton once shown is not hidden again by the next.
 */
import { SkeletonPlaceholder } from "@carbon/react";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { ScreenState } from "../states.js";
import type { CalendarView } from "./days.js";

/** How long a wait runs before its skeleton shows. */
export const LOADING_DELAY_MS = 300;

/** A gap this short between one wait ending and the next beginning (the chunk, then the calendar) keeps them one wait. */
const SAME_WAIT_MS = 100;

/** The current run of waits: when it began, how many calendars wait in it, and when the last stopped. */
const run = { since: null as number | null, waiting: 0, endedAt: null as number | null };

function monotonicNow(): number {
  return globalThis.performance?.now() ?? Date.now();
}

/** What a waiting calendar's skeleton needs: whether the wait is said yet, and how long its reveal still waits. */
export interface LoadingShown {
  /** The wait has run `LOADING_DELAY_MS`: the loading state is said. */
  shown: boolean;
  /** Takes the skeleton's element, whose reveal is held for the wait left once that is measured. */
  reveal: (element: unknown) => void;
}

/** The part of the skeleton's element the measured wait is written to. */
interface Revealed {
  style: { animationDelay: string };
}

/**
 * When a calendar's skeleton shows: once `LOADING_DELAY_MS` has run since the
 * first of a run of waits began. The skeleton's own reveal is a CSS animation
 * held for the wait left, so a capture waiting on running animations waits for it,
 * and a server render, before any effect, already holds it unseen; `shown`
 * says the wait aloud at the same moment.
 */
export function useLoadingShown(loading: boolean): LoadingShown {
  const [shown, setShown] = useState(false);
  const skeleton = useRef<Revealed | null>(null);
  const reveal = useCallback((element: unknown): void => {
    // The element React draws for the skeleton, whatever DOM typing the caller compiles with.
    skeleton.current = element as Revealed | null;
  }, []);
  // Turning false forgets the wait at once, so the next one waits again.
  if (!loading && shown) setShown(false);
  useEffect(() => {
    if (!loading) return;
    const now = monotonicNow();
    const fresh = run.since === null || (run.waiting === 0 && run.endedAt !== null && now - run.endedAt > SAME_WAIT_MS);
    if (fresh) run.since = now;
    run.waiting += 1;
    const remaining = Math.max(0, LOADING_DELAY_MS - (now - (run.since ?? now)));
    // The render held it for the whole delay; a wait already under way holds it only for what is left.
    if (skeleton.current !== null) skeleton.current.style.animationDelay = `${String(remaining)}ms`;
    const timer = setTimeout(() => {
      setShown(true);
    }, remaining);
    return () => {
      clearTimeout(timer);
      run.waiting -= 1;
      if (run.waiting === 0) run.endedAt = monotonicNow();
    };
  }, [loading]);
  return { shown: loading && shown, reveal };
}

/** When it shows comes from `useLoadingShown`; before, it holds its place unseen. */
export interface CalendarSkeletonProps extends LoadingShown {
  view: CalendarView;
  /** The half-hour rows a time grid shows. */
  slots: number;
}

/** The grid's skeleton and, once shown, the loading state said beside it. */
export function CalendarSkeleton(props: CalendarSkeletonProps): ReactNode {
  const { view, slots, shown, reveal } = props;
  return (
    <div className="as-ds-calendar__loading" data-shown={shown ? "true" : "false"}>
      {shown ? (
        <div className="cds--visually-hidden">
          <ScreenState state={{ kind: "loading", detail: "Loading events" }} />
        </div>
      ) : null}
      <div
        className="as-ds-calendar__skeleton"
        data-view={view}
        aria-hidden="true"
        ref={reveal}
        // The whole wait until the effect measures what is left; never a chosen length.
        style={{ animationDelay: `${String(LOADING_DELAY_MS)}ms` }}
      >
        {view === "month" || view === "year" || view === "agenda" ? (
          <SkeletonPlaceholder />
        ) : (
          <>
            <div className="as-ds-calendar__skeleton-head">
              <SkeletonPlaceholder />
            </div>
            <div className="as-ds-calendar__skeleton-slots">
              <SkeletonPlaceholder />
              {Array.from({ length: slots }, (_, index) => (
                <span key={index} className="as-ds-calendar__skeleton-slot" />
              ))}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

/** The toolbar's shape, for the placeholder drawn before the calendar's chunk has loaded. */
export function CalendarToolbarSkeleton(props: { views: number; actions: boolean }): ReactNode {
  return (
    <div className="as-ds-calendar__toolbar" aria-hidden="true">
      <div className="as-ds-calendar__nav">
        <span className="as-ds-calendar__skeleton-today">
          <SkeletonPlaceholder />
        </span>
        <span className="as-ds-calendar__skeleton-icon">
          <SkeletonPlaceholder />
        </span>
        <span className="as-ds-calendar__skeleton-icon">
          <SkeletonPlaceholder />
        </span>
        <span className="as-ds-calendar__skeleton-title">
          <SkeletonPlaceholder />
        </span>
      </div>
      {props.views < 2 ? null : (
        <span className="as-ds-calendar__skeleton-views">
          <SkeletonPlaceholder />
        </span>
      )}
      {props.actions ? (
        <span className="as-ds-calendar__skeleton-actions">
          <SkeletonPlaceholder />
        </span>
      ) : null}
    </div>
  );
}
