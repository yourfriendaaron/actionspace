/**
 * `KeyNumberStrip`: a page's headline numbers in one full-width row on one
 * layer, each a `StatTile`. Carbon ships no stat row, so this lays its cells
 * out on Carbon's tokens (`DSN-14`).
 *
 * - The cells share the row's width evenly; past the width a cell needs,
 *   they wrap, one to a row on a phone (`DSN-21`), and the cells of a wrapped
 *   last row grow to fill it, so no row stops short of the grid's end.
 * - The strip is the tile: a `StatTile` inside it draws no tile of its own,
 *   so the numbers read as one group rather than a row of boxes.
 * - It takes its cells and computes nothing (`DSN-10`).
 */

import { createContext, useContext, type ReactNode } from "react";

import { refuseEscapeHatches } from "./refusals.js";

export interface KeyNumberStripProps {
  /** Its cells, in reading order: `StatTile`s, or a cell's state while its number loads or fails. */
  children: ReactNode;
}

const InStrip = createContext(false);

/** True inside a `KeyNumberStrip`, where a `StatTile` is a cell rather than a tile. */
export function useInKeyNumberStrip(): boolean {
  return useContext(InStrip);
}

/** The headline numbers, in one full-width row. */
export function KeyNumberStrip(props: KeyNumberStripProps): ReactNode {
  refuseEscapeHatches("KeyNumberStrip", props);
  return (
    <div className="as-ds-key-numbers" data-cf="key-number-strip">
      <InStrip.Provider value={true}>{props.children}</InStrip.Provider>
    </div>
  );
}
