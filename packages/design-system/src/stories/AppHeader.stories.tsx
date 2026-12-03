/**
 * `AppHeader`: the one header every surface fills. The admin's full header
 * (logo, name, seven tabs with a count, the marker, the gear and Sign out),
 * a section with a second tab row, an app's own actions, an Add menu opened
 * over the second row, and the brand bar
 * alone, with and without a logo. Every one carries the Theme control
 * immediately before Sign out, or last without it; `ThemeChoices` opens it.
 * Below lg the tabs and Sign out are in the side menu the menu button opens. A
 * tab row wider than the screen scrolls sideways while the page does not
 * (`DSN-21`) and opens showing the current tab, the last one included;
 * `ManyTabs` overflows both rows, each fading its trailing edge.
 * `CountedTabsAndActions` gives its counts a tone and, from lg, moves the
 * tabs the bar has no room for into More; `MoreOpened` opens it. Links
 * are inert: this is a frame.
 */

import { HeaderGlobalAction, OverflowMenu, OverflowMenuItem, Tag } from "@carbon/react";
import { Add, Search } from "@carbon/react/icons/index.js";
import type { Meta, StoryObj } from "@storybook/react-vite";
import type { ReactNode } from "react";

import { AppHeader, type AppHeaderTab } from "../app-header.js";

const meta = {
  component: AppHeader,
  title: "Shell/AppHeader",
} satisfies Meta<typeof AppHeader>;

export default meta;
type Story = StoryObj<typeof meta>;

/**
 * A neutral placeholder wordmark, monochrome as an adopter's logo is (black, SVG's default fill): a mark
 * and three bars standing for letters. No adopter's artwork.
 */
const PLACEHOLDER_LOGO = `data:image/svg+xml,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="16" viewBox="0 0 64 16">' +
    '<circle cx="8" cy="8" r="7"/>' +
    '<rect x="20" y="3" width="12" height="10" rx="2"/>' +
    '<rect x="35" y="3" width="12" height="10" rx="2"/>' +
    '<rect x="50" y="3" width="12" height="10" rx="2"/>' +
    "</svg>",
)}`;

/**
 * The placeholder with lettering on a baseline 4 units above its bottom and one
 * bar descending below it, as a wordmark with a descender is drawn.
 */
const DESCENDER_LOGO = `data:image/svg+xml,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="16" viewBox="0 0 64 16">' +
    '<circle cx="8" cy="7.5" r="4.5"/>' +
    '<rect x="20" y="3" width="12" height="9" rx="2"/>' +
    '<rect x="35" y="3" width="12" height="13" rx="2"/>' +
    '<rect x="50" y="3" width="12" height="9" rx="2"/>' +
    "</svg>",
)}`;

const ADMIN_TABS: readonly AppHeaderTab[] = [
  { label: "Home", href: "#home" },
  { label: "People", href: "#people", current: true },
  { label: "Apps", href: "#apps" },
  { label: "Approvals", href: "#approvals", count: 3, countLabel: "waiting" },
  { label: "Audit", href: "#audit" },
  { label: "Mandates", href: "#mandates" },
  { label: "Kill switch", href: "#kill-switch" },
];

const LOCAL_MARKER = (
  <Tag type="purple" size="sm">
    local
  </Tag>
);

/**
 * The admin: logo, name, its seven sections with the waiting count, the local marker, the gear and Sign out.
 * As the kernel's admin passes it with a logo, `compactName="hide"`: below 480 px the logo stands alone.
 */
export const Admin: Story = {
  args: {
    brand: { name: "admin", href: "#home", logoSrc: PLACEHOLDER_LOGO, logoWidth: 64 },
    tabs: ADMIN_TABS,
    marker: LOCAL_MARKER,
    settingsHref: "#settings",
    signOutAction: "/sign-out",
    compactName: "hide",
  },
};

/**
 * A large app: more sections than the bar holds at lg and more pages than a
 * phone shows. Each row scrolls alone and fades its trailing edge while tabs
 * lie past it.
 */
export const ManyTabs: Story = {
  args: {
    brand: { name: "operations", href: "#overview", logoSrc: PLACEHOLDER_LOGO },
    tabs: [
      { label: "Overview", href: "#overview", current: true },
      ...["Customers", "Orders", "Invoices", "Payments", "Refunds", "Shipments", "Inventory", "Suppliers", "Reports", "Integrations", "Billing"].map(
        (label) => ({ label, href: `#${label.toLowerCase()}` }),
      ),
    ],
    subTabs: [
      { label: "Summary", href: "#summary", current: true },
      ...["Open orders", "Back orders", "Returns", "Cancellations", "Disputes", "Exceptions", "Archive"].map((label) => ({
        label,
        href: `#${label.toLowerCase().replace(" ", "-")}`,
      })),
    ],
    settingsHref: "#settings",
    signOutAction: "/sign-out",
  },
};

/**
 * A section on its last page: at 375 px the current page sits past the
 * phone's edge of the second tab row, so the row opens scrolled to show it.
 */
export const OnTheLastPage: Story = {
  args: {
    brand: { name: "admin", href: "#home", logoSrc: PLACEHOLDER_LOGO },
    tabs: ADMIN_TABS.map((tab) => ({ ...tab, current: tab.href === "#audit" })),
    subTabs: [
      { label: "Events", href: "#events" },
      { label: "Exports", href: "#exports" },
      { label: "Retention", href: "#retention" },
      { label: "Legal holds", href: "#legal-holds" },
      { label: "Access reviews", href: "#access-reviews", current: true },
    ],
    marker: LOCAL_MARKER,
    settingsHref: "#settings",
    signOutAction: "/sign-out",
  },
};

/** A section with several pages: its pages are a second row under the bar, one with a count. */
export const WithSubTabs: Story = {
  args: {
    brand: { name: "admin", href: "#home", logoSrc: PLACEHOLDER_LOGO },
    tabs: [
      { label: "Home", href: "#home" },
      { label: "Audit", href: "#audit", current: true },
      { label: "Apps", href: "#apps" },
    ],
    subTabs: [
      { label: "Events", href: "#events", current: true },
      { label: "Exports", href: "#exports", count: 2, countLabel: "running" },
      { label: "Retention", href: "#retention" },
    ],
    settingsHref: "#settings",
    signOutAction: "/sign-out",
  },
};

/** Eight sections, each with a count, two of them red for counts that ask for action (one late in the row); the last is current. */
const COUNTED_TABS: readonly AppHeaderTab[] = [
  { label: "Queue", href: "#queue", count: 18, countLabel: "waiting", tone: "alert" },
  { label: "Cases", href: "#cases", count: 42, countLabel: "open" },
  { label: "Schedule", href: "#schedule", count: 7, countLabel: "today" },
  { label: "Documents", href: "#documents", count: 126, countLabel: "unread" },
  { label: "Contacts", href: "#contacts", count: 31, countLabel: "new" },
  { label: "Tasks", href: "#tasks", count: 9, countLabel: "due" },
  { label: "Escalations", href: "#escalations", count: 3, countLabel: "overdue", tone: "alert" },
  { label: "Reports", href: "#reports", count: 5, countLabel: "ready", current: true },
];

/**
 * A busy bar: eight counted sections, two in red (`tone: "alert"`), the
 * local marker, Search, the gear, the Theme control and Sign out. From lg
 * the tabs that do not fit move, in order, into More at the end of the row;
 * the current one is among them below 1920 px, so More carries the current
 * underline. A second row carries a red count too.
 */
export const CountedTabsAndActions: Story = {
  args: {
    brand: { name: "service desk", href: "#queue", logoSrc: PLACEHOLDER_LOGO, logoWidth: 64 },
    tabs: COUNTED_TABS,
    subTabs: [
      { label: "This week", href: "#this-week", current: true },
      { label: "Flagged", href: "#flagged", count: 2, countLabel: "flagged", tone: "alert" },
      { label: "Archive", href: "#archive" },
    ],
    marker: LOCAL_MARKER,
    actions: (
      <HeaderGlobalAction aria-label="Search">
        <Search size={20} />
      </HeaderGlobalAction>
    ),
    settingsHref: "#settings",
    signOutAction: "/sign-out",
  },
};

/** The same bar with More opened: the tabs in it keep their counts and tones, the current one marked. */
export const MoreOpened: Story = {
  args: CountedTabsAndActions.args,
  play: async ({ canvas, userEvent }) => {
    // Below lg the tabs are in the side menu and the bar has no More.
    const more = canvas.queryByRole("link", { name: "More" });
    if (more !== null) await userEvent.click(more);
  },
};

/** The Add icon at the size Carbon's header actions draw theirs. */
function AddIcon(props: object): ReactNode {
  return <Add {...props} size={20} />;
}

/**
 * An app's Add menu, Carbon's `OverflowMenu` in `actions`, opened over the
 * second tab row: the header is the menu's floating-menu container, so the
 * menu stacks with the header and its first item shows above the row.
 * Carbon places the menu once, as it opens, from the header's metrics, so the
 * story renders only once the header's webfonts have loaded: opened in the
 * fallback font, the menu would keep that font's place.
 */
export const WithAnAddMenu: Story = {
  loaders: [async () => Promise.all(["300", "400", "600"].map((weight) => document.fonts.load(`${weight} 1em "IBM Plex Sans"`)))],
  args: {
    brand: { name: "IR CRM", href: "#contacts" },
    tabs: [
      { label: "Contacts", href: "#contacts", current: true },
      { label: "Activities", href: "#activities" },
    ],
    subTabs: [
      { label: "People", href: "#people", current: true },
      { label: "Firms", href: "#firms" },
    ],
    actions: (
      <OverflowMenu aria-label="Add" iconDescription="Add" renderIcon={AddIcon} size="lg" flipped open className="cds--header__action">
        <OverflowMenuItem itemText="New contact" />
        <OverflowMenuItem itemText="New activity" />
      </OverflowMenu>
    ),
    settingsHref: "#settings",
    signOutAction: "/auth/logout",
  },
};

/** An app without a logo: its name, its tabs, its own search and add buttons, the gear and Sign out. */
export const AppWithActions: Story = {
  args: {
    brand: { name: "IR CRM", href: "#contacts" },
    tabs: [
      { label: "Contacts", href: "#contacts", current: true },
      { label: "Activities", href: "#activities" },
    ],
    actions: (
      <>
        <HeaderGlobalAction aria-label="Search">
          <Search size={20} />
        </HeaderGlobalAction>
        <HeaderGlobalAction aria-label="Add contact" tooltipAlignment="end">
          <Add size={20} />
        </HeaderGlobalAction>
      </>
    ),
    settingsHref: "#settings",
    signOutAction: "/auth/logout",
  },
};

/** The brand bar of a kernel page outside the admin: the logo and the short name, nothing else. */
export const BrandBar: Story = {
  args: {
    brand: { name: "os", href: "#home", logoSrc: PLACEHOLDER_LOGO },
  },
};

/** A wordmark with a descender (`logoDescent`): its lettering and the name share one text baseline. */
export const BrandOnItsBaseline: Story = {
  args: {
    brand: { name: "os", href: "#home", logoSrc: DESCENDER_LOGO, logoWidth: 64, logoDescent: 4 },
  },
};

/**
 * An app with a long name beside its logo, with `compactName="hide"`: below
 * 480 px the name is hidden visually, never cut to a few letters, and the
 * link still carries it for a screen reader.
 */
export const LongName: Story = {
  args: {
    brand: { name: "Investor Relations Workspace", href: "#home", logoSrc: PLACEHOLDER_LOGO },
    tabs: ADMIN_TABS,
    signOutAction: "/sign-out",
    compactName: "hide",
  },
};

/** The same header with the default `compactName`: below 480 px the name is cut with an ellipsis. */
export const LongNameEllipsized: Story = {
  args: {
    brand: { name: "Investor Relations Workspace", href: "#home", logoSrc: PLACEHOLDER_LOGO },
    tabs: ADMIN_TABS,
    signOutAction: "/sign-out",
  },
};

/** The brand bar with no logo configured: the name alone, and no image requested. */
export const BrandBarWithoutLogo: Story = {
  args: {
    brand: { name: "os", href: "#home" },
  },
};

/**
 * The Theme control opened: Match device, Light and Dark under the bar's right
 * end, the current choice pressed and checked. A frame with no provider, so a
 * choice here closes the popover and changes nothing.
 */
export const ThemeChoices: Story = {
  args: {
    brand: { name: "admin", href: "#home", logoSrc: PLACEHOLDER_LOGO },
    tabs: ADMIN_TABS,
    settingsHref: "#settings",
    signOutAction: "/sign-out",
  },
  play: async ({ canvas, userEvent }) => {
    // By its label: Testing Library names Carbon's icon buttons from their hidden tooltip, as nothing.
    await userEvent.click(canvas.getByLabelText("Theme", { selector: "button" }));
  },
};
