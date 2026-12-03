/**
 * `SideNavHeaderItems`: Carbon's responsive UI Shell with valid list markup.
 * The menu button opens the side nav; below Carbon's `lg` the side nav lists
 * the header's sections above its own links, from `lg` the header shows them
 * and the side nav its own links alone. The side nav opens expanded, so the
 * baselines show it. Links are inert: this is a frame.
 */

import {
  Header,
  HeaderMenuButton,
  HeaderMenuItem,
  HeaderName,
  HeaderNavigation,
  SideNav,
  SideNavItems,
  SideNavLink,
} from "@carbon/react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";

import { SideNavHeaderItems } from "../side-nav-header-items.js";

function HeaderSections() {
  return (
    <>
      <HeaderMenuItem href="#registry" isCurrentPage>
        Registry
      </HeaderMenuItem>
      <HeaderMenuItem href="#audit">Audit</HeaderMenuItem>
      <HeaderMenuItem href="#grants">Grants</HeaderMenuItem>
    </>
  );
}

function ResponsiveShell() {
  const [expanded, setExpanded] = useState(true);
  return (
    <Header aria-label="Actionspace operator console">
      <HeaderMenuButton
        aria-label={expanded ? "Close menu" : "Open menu"}
        isActive={expanded}
        aria-expanded={expanded}
        onClick={() => setExpanded((open) => !open)}
      />
      <HeaderName href="#registry" prefix="">
        Actionspace console
      </HeaderName>
      <HeaderNavigation aria-label="Console sections">
        <HeaderSections />
      </HeaderNavigation>
      <SideNav aria-label="Side navigation" expanded={expanded} isPersistent={false}>
        <SideNavItems>
          <SideNavHeaderItems hasDivider>
            <HeaderSections />
          </SideNavHeaderItems>
          <SideNavLink href="#settings">Settings</SideNavLink>
          <SideNavLink href="#help">Help</SideNavLink>
        </SideNavItems>
      </SideNav>
    </Header>
  );
}

const meta = {
  component: SideNavHeaderItems,
  title: "Shell/SideNavHeaderItems",
} satisfies Meta<typeof SideNavHeaderItems>;

export default meta;
type Story = StoryObj<typeof meta>;

/** The header's sections and the side nav's own links, one list with an item per entry. */
export const InResponsiveShell: Story = {
  args: { children: null },
  render: () => <ResponsiveShell />,
};
