/**
 * `Collapse` (`DSN-22`): the region an expand/collapse control opens and
 * closes grows and shrinks to its content's height instead of changing in one
 * frame. Its control carries `aria-expanded` and `aria-controls={id}`.
 *
 * - The element stays on the page, open or closed, so `aria-controls` always
 *   names something, and by default its children stay mounted closed, as
 *   Carbon's `Accordion` keeps a closed item's: a field keeps what was typed
 *   into it. `mount="open"` mounts them only while it is open or closing:
 *   on the first open, fresh on each open after a close has settled, and
 *   unmounted once the close settles, so a fold that fetches loads only when
 *   opened and a reply form opens empty. Reopened while it closes, its
 *   children were never unmounted and keep their state.
 * - It opens on Carbon's `$duration-moderate-01`, height and opacity
 *   together: its grid row goes from `0fr` to `1fr`, which needs no measured
 *   height, so content that changes size while open is followed.
 * - While it closes its children are drawn closing and `inert`, so a press
 *   cannot land on what is going away; when the transition ends
 *   (`usePresence`) they are `hidden`, out of the accessibility tree and
 *   the tab order, until it opens again, and the element leaves the layout
 *   (`_presence.scss`), so a `Stack`'s gap does not count a closed region.
 * - Its content is clipped only while it opens or closes: once the opening
 *   has ended it is marked settled and nothing inside is clipped, so a
 *   Carbon `Dropdown` or `MultiSelect` menu inside it shows whole, as
 *   Carbon's open `Accordion` item lets it.
 * - A region open on its first render is drawn open, with no motion, and
 *   under `prefers-reduced-motion: reduce` it opens and closes in one frame.
 */

import type { ReactNode } from "react";
import { usePresence } from "./presence.js";
import { oneOf, refuseEscapeHatches } from "./refusals.js";

export interface CollapseProps {
  /** The element's id: what the control's `aria-controls` names. */
  id: string;
  /** Whether the region is open. */
  open: boolean;
  /** The region's content: drawn while open or closing, then `hidden`, or unmounted under `mount="open"`. */
  children: ReactNode;
  /**
   * When the content is mounted: `"always"` (the default) keeps it mounted
   * closed, so what was typed stays; `"open"` mounts it on each open and
   * unmounts it once the close has settled.
   */
  mount?: "always" | "open";
}

const MOUNTS = ["always", "open"] as const;

export function Collapse(props: CollapseProps): ReactNode {
  refuseEscapeHatches("Collapse", props);
  const { id, open, children } = props;
  const mount = props.mount === undefined ? "always" : oneOf("Collapse", "mount", MOUNTS, props.mount);
  const { mounted, shown, settled, leaving, ref } = usePresence(open, { appear: false });
  const className = settled
    ? "as-ds-collapse as-ds-collapse--open as-ds-collapse--settled"
    : shown
      ? "as-ds-collapse as-ds-collapse--open"
      : "as-ds-collapse";
  return (
    <div ref={ref} id={id} className={className} inert={leaving}>
      <div className="as-ds-collapse__content" hidden={!mounted}>
        {mounted || mount === "always" ? children : null}
      </div>
    </div>
  );
}
