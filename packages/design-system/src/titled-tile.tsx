/**
 * `TitledTile`: one block of a page's content on its own layer, a header row
 * over its body. Carbon's `Tile` has no header region, and a hairline across
 * a `Tile`'s padding would restyle it (`DSN-14`), so this lays the two rows
 * out on Carbon's tokens.
 *
 * - The tile is set apart from the page by the layer token (`--cds-layer`,
 *   `$layer-01` on the theme's background) and its header from its body by a
 *   hairline (`--cds-border-subtle`), never by a border or a shadow.
 * - The header holds the title at the left and `aside` at the right: a small
 *   mode switch, a link or a menu. The aside keeps its own width, so a
 *   `ContentSwitcher` there is compact rather than the tile's width.
 * - A tile fills its grid cell's height, so tiles side by side end level.
 * - No title element: a package cannot know the document outline; the caller
 *   passes a `Heading` when the title is one.
 */

import type { ReactNode } from "react";

import { refuseEscapeHatches } from "./refusals.js";

export interface TitledTileProps {
  /** The tile's title, at the left of its header. */
  title: ReactNode;
  /** At the right of the header: a mode switch, a link or a menu. */
  aside?: ReactNode;
  children: ReactNode;
}

/** A block of content on its own layer, with a header row. */
export function TitledTile(props: TitledTileProps): ReactNode {
  refuseEscapeHatches("TitledTile", props);
  const { title, aside, children } = props;
  return (
    <div className="as-ds-tile" data-cf="titled-tile">
      <div className="as-ds-tile__header">
        <div className="as-ds-tile__title">{title}</div>
        {aside === undefined ? null : <div className="as-ds-tile__aside">{aside}</div>}
      </div>
      <div className="as-ds-tile__body">{children}</div>
    </div>
  );
}
