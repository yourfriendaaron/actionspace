/**
 * A screen opens a record in a modal or a side panel by handing it the
 * record, and closes it by handing it `null` (`DSN-22`). Both are built on
 * `usePresence` (`./presence`):
 *
 * - The record arrives with the overlay closed, and the overlay opens on the
 *   commit after it mounts, so Carbon's enter transition runs: a Carbon modal
 *   mounted with `open` already true draws open in one frame.
 * - On `null` the last record stays rendered, closed and `inert`, while the
 *   exit plays over Carbon's `$duration-moderate-02`; the overlay unmounts
 *   when its transitions end, at once under reduced motion.
 *
 * `RecordModal` is Carbon's `Modal`, every prop but `open` passed through, its
 * heading and body read from the record. `RecordSidePanel` is the panel
 * Carbon's React package does not ship: a region at the inline end, on the
 * drawer layer under the header (`DSN-21`), named by its heading, with a close
 * control. It takes focus on its heading when it opens, closes on Escape, and
 * gives focus back to what held it before when it closes.
 */

import { IconButton, Modal, type ModalProps } from "@carbon/react";
import { Close } from "@carbon/react/icons/index.js";
import { useCallback, useId, useLayoutEffect, useRef, type KeyboardEvent, type ReactNode } from "react";
import { useFocusOnceRendered } from "./focus.js";
import { usePresence } from "./presence.js";
import { refuseEscapeHatches } from "./refusals.js";

export type RecordModalProps<T> = Omit<ModalProps, "open" | "children" | "modalHeading"> & {
  /** The record the modal shows, or `null` to close it. */
  value: T | null;
  /** The heading: text, or the record's own. */
  modalHeading?: string | ((value: T) => string);
  /** The body, read from the record. */
  children: (value: T) => ReactNode;
};

export function RecordModal<T>(props: RecordModalProps<T>): ReactNode {
  refuseEscapeHatches("RecordModal", props);
  const { value, modalHeading, children, ...modal } = props;
  const { mounted, shown, leaving, value: record, ref } = usePresence(value);
  if (!mounted || record === null) return null;
  const heading = typeof modalHeading === "function" ? modalHeading(record) : modalHeading;
  return (
    <Modal
      {...modal}
      {...(heading === undefined ? {} : { modalHeading: heading })}
      ref={ref}
      open={shown}
      inert={leaving}
    >
      {children(record)}
    </Modal>
  );
}

/** What focus return reads of an element that held focus; the DOM element in a browser. */
interface FocusHolder {
  readonly isConnected: boolean;
  focus?: () => void;
}

/** What focus return reads of the document. */
interface FocusDocument {
  readonly activeElement: FocusHolder | null;
  readonly body: unknown;
}

/** What focus return reads of the panel. */
interface PanelElement {
  contains(other: FocusHolder): boolean;
}

export interface RecordSidePanelProps<T> {
  /** The record the panel shows, or `null` to close it. */
  value: T | null;
  /** The panel's heading, its accessible name: the record's own, such as its name. */
  heading: (value: T) => string;
  /** The body, read from the record. */
  children: (value: T) => ReactNode;
  /** Called on the close control and on Escape; the screen closes it by passing `null`. */
  onRequestClose: () => void;
  /** The close control's label; "Close" unless given. */
  closeLabel?: string;
}

export function RecordSidePanel<T>(props: RecordSidePanelProps<T>): ReactNode {
  refuseEscapeHatches("RecordSidePanel", props);
  const { value, heading, children, onRequestClose, closeLabel = "Close" } = props;
  const { mounted, shown, leaving, value: record, ref: presenceRef } = usePresence(value);
  const headingId = useId();
  const { ref: headingRef, request } = useFocusOnceRendered<HTMLHeadingElement>();
  const panel = useRef<PanelElement | null>(null);
  const attach = useCallback(
    (element: HTMLElement | null) => {
      panel.current = element as unknown as PanelElement | null;
      presenceRef(element);
    },
    [presenceRef],
  );

  // Focus moves in on open and back out on close, to what held it before.
  const open = mounted && !leaving;
  useLayoutEffect(() => {
    const page = (globalThis as { document?: FocusDocument }).document;
    if (!open || page === undefined) return undefined;
    const before = page.activeElement;
    request();
    return () => {
      const active = page.activeElement;
      const inside = active === null || active === page.body || panel.current?.contains(active) === true;
      if (inside && before !== null && before !== page.body && before.isConnected) before.focus?.();
    };
  }, [open, request]);

  if (!mounted || record === null) return null;
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== "Escape") return;
    event.stopPropagation();
    onRequestClose();
  };
  return (
    <aside
      ref={attach}
      className={shown ? "as-ds-side-panel as-ds-side-panel--open" : "as-ds-side-panel"}
      aria-labelledby={headingId}
      data-cf="side-panel"
      inert={leaving}
      onKeyDown={onKeyDown}
    >
      <div className="as-ds-side-panel__header">
        <h2 ref={headingRef} id={headingId} tabIndex={-1} className="as-ds-side-panel__heading">
          {heading(record)}
        </h2>
        <IconButton kind="ghost" size="lg" label={closeLabel} align="left" onClick={onRequestClose}>
          <Close />
        </IconButton>
      </div>
      <div className="as-ds-side-panel__body">{children(record)}</div>
    </aside>
  );
}
