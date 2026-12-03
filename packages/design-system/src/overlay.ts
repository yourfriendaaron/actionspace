/**
 * The page behind a full-screen layer stays still (`DSN-21`): a drawer, a
 * sheet or a full-screen dialog calls `useScrollLock(open)`, and while any
 * caller holds the lock the document does not scroll under it.
 *
 * - The lock is counted per document, so a drawer that opens a dialog and
 *   closes before it never releases the dialog's lock, and the first style
 *   the document had is the one restored when the last holder lets go.
 * - `overflow: hidden` on the root element stops the scroll, touch included
 *   in every current engine; `overscroll-behavior: none` stops the scroll
 *   chaining out of the layer's own scroller.
 * - The scrollbar the lock removes is given back as inline-end padding, so
 *   the page behind does not jump sideways when the layer opens.
 */

import { useLayoutEffect } from "react";

/** The members of a document the lock reads and writes. */
interface LockDocument {
  documentElement: {
    clientWidth: number;
    style: { overflow: string; overscrollBehavior: string; paddingInlineEnd: string };
  };
  defaultView: { innerWidth: number } | null;
}

interface Held {
  holders: number;
  overflow: string;
  overscroll: string;
  padding: string;
}

const held = new WeakMap<LockDocument, Held>();

function lock(document_: LockDocument): void {
  const root = document_.documentElement;
  const current = held.get(document_);
  if (current !== undefined) {
    current.holders += 1;
    return;
  }
  const view = document_.defaultView;
  const scrollbar = view === null ? 0 : view.innerWidth - root.clientWidth;
  held.set(document_, {
    holders: 1,
    overflow: root.style.overflow,
    overscroll: root.style.overscrollBehavior,
    padding: root.style.paddingInlineEnd,
  });
  root.style.overflow = "hidden";
  root.style.overscrollBehavior = "none";
  if (scrollbar > 0) root.style.paddingInlineEnd = `${String(scrollbar)}px`;
}

function release(document_: LockDocument): void {
  const current = held.get(document_);
  if (current === undefined) return;
  current.holders -= 1;
  if (current.holders > 0) return;
  held.delete(document_);
  const root = document_.documentElement;
  root.style.overflow = current.overflow;
  root.style.overscrollBehavior = current.overscroll;
  root.style.paddingInlineEnd = current.padding;
}

/** Holds the document still while `locked`; releases on unlock or unmount. */
export function useScrollLock(locked: boolean): void {
  useLayoutEffect(() => {
    const target = (globalThis as { document?: LockDocument }).document;
    if (!locked || target === undefined) return undefined;
    lock(target);
    return () => release(target);
  }, [locked]);
}
