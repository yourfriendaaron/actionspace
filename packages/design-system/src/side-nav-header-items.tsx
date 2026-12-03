/**
 * `SideNavHeaderItems`: the header's menu items repeated in the side nav
 * below Carbon's `lg`, as Carbon's responsive UI Shell shows them. Carbon's
 * `HeaderSideNavItems` renders a `<ul>`, and its documented place is directly
 * inside `SideNavItems`, another `<ul>`: a list inside a list with no item
 * between them, which axe's `list` rule fails (WCAG 1.3.1, `DSN-23`). This is
 * `HeaderSideNavItems` inside an `<li>`, so `SideNavItems` holds only list
 * items. Carbon's styles select the inner list as a descendant of the side
 * nav, so the frame looks as Carbon's does.
 *
 * Its children are `HeaderMenuItem`s and `HeaderMenu`s, each an `<li>`.
 */

import { HeaderSideNavItems } from "@carbon/react";
import type { ReactNode } from "react";

import { refuseEscapeHatches } from "./refusals.js";

export interface SideNavHeaderItemsProps {
  /** The header's `HeaderMenuItem`s and `HeaderMenu`s. */
  children: ReactNode;
  /** A rule under the items, between them and the side nav's own links. */
  hasDivider?: boolean;
}

/** Carbon's `HeaderSideNavItems` as one list item of `SideNavItems`. */
export function SideNavHeaderItems(props: SideNavHeaderItemsProps): ReactNode {
  refuseEscapeHatches("SideNavHeaderItems", props);
  const { children, hasDivider = false } = props;
  return (
    <li>
      <HeaderSideNavItems hasDivider={hasDivider}>{children}</HeaderSideNavItems>
    </li>
  );
}
