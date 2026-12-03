/**
 * `AppHeader`: the one header every surface wears, the kernel's pages and each
 * app's, so moving between them reads as one product and each is told apart by
 * its name. Composed from Carbon's UI Shell `Header` (`DSN-14`): Carbon's shell
 * has no brand slot for a logo beside a name, no second tab row, and no side
 * menu that opens with no script, and every adopter would otherwise write the
 * same composition.
 *
 * - The brand, left: the adopter's logo when `logoSrc` is given (a monochrome
 *   SVG drawn 16 px high, inverted by `styles.scss` under Carbon's g90 or
 *   g100 class, and under a root marked `data-theme="system"` while the
 *   device prefers dark, for a page that follows the device), then
 *   the surface's name in lowercase, the pair linking to the surface's home.
 *   No logo: the name alone, and no image request. The two are centred as
 *   boxes, unless `logoDescent` names how far the wordmark's lettering sits
 *   above the image's bottom (its descender): then they share one text
 *   baseline, the logo drawn that much below it.
 * - A divider, then the top tabs: Carbon's header menu items, the current one
 *   `aria-current="page"` with Carbon's accent underline, each with an optional
 *   count and the words a screen reader hears after it (`countLabel`, hidden
 *   with Carbon's `cds--visually-hidden`). A count is Carbon's gray tag, or
 *   its red tag with `tone: "alert"`. `subTabs` are a second row under the
 *   bar.
 * - From Carbon's `lg`, once the script runs, the top tab row is fitted to the
 *   bar (`useTabFit`): it takes the room the brand and the right side leave,
 *   and the tabs that do not fit move, in order, into More, Carbon's
 *   `HeaderMenu` at the row's end, so the row never scrolls under the actions
 *   and Carbon's divider and padding stay.
 * - Right, in this order: `marker`, `actions` (the surface's
 *   `HeaderGlobalAction`s), the settings gear when `settingsHref` is given,
 *   the Theme control, and Sign out when `signOutAction` is given, a
 *   same-origin form POST to that path; submitting it ends the session's
 *   shared `useResource` reads in this tab and the origin's other tabs
 *   (`live/resources.ts`). The gear and Sign out have no
 *   default: each surface passes its own. The bar is Carbon's floating-menu
 *   container, so an `OverflowMenu` in `actions` opens inside the header's
 *   stacking context, over the second tab row rather than under it.
 * - The Theme control is on every header, in that one place: immediately
 *   before Sign out, or last without it, so it never moves between surfaces
 *   and stays in the bar at every width. Its icon shows the current choice
 *   (`theme-choice.tsx`: Match device, Light, Dark), and it opens the three
 *   choices, the current one pressed and checked, in an HTML `popover` under
 *   the bar's right end, so it opens with no script. In a client bundle a
 *   choice applies through the nearest `ThemeChoiceProvider` (`mountApp`'s);
 *   on a server-rendered page React never hydrates, `themeForm` makes each
 *   choice a same-origin form POST that the page's server keeps.
 * - Below Carbon's `lg` breakpoint (1056 px) the top tabs and Sign out are in
 *   the side menu, Carbon's responsive UI Shell pattern: `HeaderMenuButton`
 *   first in the bar opens a `SideNav` that lists the tabs through
 *   `SideNavHeaderItems`, then Sign out, and the bar's own Sign out is
 *   hidden. The side nav is an HTML `popover`, so it opens with no script.
 * - A tab row wider than its room (the second row, and the top row where
 *   nothing fits it) scrolls sideways on its own, so the page never does
 *   (`DSN-21`), and opens showing its current tab:
 *   `styles.scss` makes that tab the row's initial scroll target, which a
 *   server-rendered page gets with no script, and an effect scrolls it into
 *   view in a client bundle, for a browser without that property and for a
 *   tab that becomes current without a page load.
 *
 * It renders on the server and in a client bundle alike: no browser API in
 * render, and its effects run only in the browser. Its one state is how many
 * top tabs fit, set only when the bar resizes, so a keystroke elsewhere in
 * the frame never renders it (`DSN-19`).
 */

import {
  Button,
  Header,
  HeaderGlobalAction,
  HeaderGlobalBar,
  HeaderMenu,
  HeaderMenuButton,
  HeaderMenuItem,
  HeaderName,
  HeaderNavigation,
  SideNav,
  SideNavItems,
  SideNavLink,
  Tag,
} from "@carbon/react";
import { Checkmark, Moon, Screen, Settings, Sun } from "@carbon/react/icons/index.js";
import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { ReactNode, RefObject } from "react";

import { endSession } from "./live/resources.js";
import { DesignSystemRefusal, oneOf, refuseEscapeHatches } from "./refusals.js";
import { SideNavHeaderItems } from "./side-nav-header-items.js";
import { THEME_CHOICES, THEME_CHOICE_LABELS, useThemeChoice } from "./theme-choice.js";
import type { ThemeChoice } from "./theme-choice.js";

/** One top tab or sub-tab: a link to one of the surface's sections. */
export interface AppHeaderTab {
  label: string;
  href: string;
  /** The section on screen: `aria-current="page"` and the accent underline. */
  current?: boolean;
  /** A number shown beside the label, such as the items waiting. */
  count?: number;
  /**
   * What the count counts, read after it by a screen reader and not shown,
   * so the tab is heard as "Approvals 4 waiting" rather than "Approvals 4".
   */
  countLabel?: string;
  /**
   * How the count draws: `"alert"` in Carbon's red tag, for a count that asks
   * for action; absent, Carbon's gray tag. Colour only: the tab is heard as
   * its label, count and `countLabel` either way, so `countLabel` says what
   * the colour means.
   */
  tone?: "alert";
}

export interface AppHeaderProps {
  /** The surface: its name (shown in lowercase), its home and the adopter's logo. */
  brand: {
    name: string;
    href: string;
    logoSrc?: string;
    /** The logo's width in px at its 16 px height, so the name does not move when the logo loads (DSN-22). */
    logoWidth?: number;
    /**
     * How far the logo's lettering sits above the image's bottom edge, in px at
     * its 16 px height: the wordmark's descent below its glyph baseline, from 0
     * to 8, kept to the half pixel. Given, the logo and the name share one text
     * baseline; absent, the two are centred as boxes.
     */
    logoDescent?: number;
  };
  tabs?: readonly AppHeaderTab[];
  /** A second row of tabs under the bar, for a section with several pages. */
  subTabs?: readonly AppHeaderTab[];
  /** A tag first on the right, such as the local-environment marker. */
  marker?: ReactNode;
  /** The surface's icon buttons, after the marker. */
  actions?: ReactNode;
  /** The settings page the gear opens; no gear without it. */
  settingsHref?: string;
  /** The same-origin path Sign out posts to; no Sign out without it. */
  signOutAction?: string;
  /**
   * For a server-rendered page React never hydrates: the Theme control's
   * choices post `theme` (`system`, `light` or `dark`) and `return` to
   * `action`, and `current` is the choice the page rendered in. Absent, the
   * control reads and sets the nearest `ThemeChoiceProvider`'s choice.
   */
  themeForm?: { action: string; returnTo: string; current: ThemeChoice };
  /**
   * The name below 480px, where a long one crowds the bar: `"ellipsis"` (the
   * default) cuts it with an ellipsis; `"hide"` leaves the logo alone there,
   * the name kept as the link's accessible name. `"hide"` takes a logo, since
   * without one the link would show nothing.
   */
  compactName?: "ellipsis" | "hide";
}

/** The gear at the size Carbon's header actions draw their icons. */
function GearIcon(props: object): ReactNode {
  return <Settings {...props} size={20} />;
}

/** The control's icon for each choice, at the size Carbon's header actions draw theirs. */
const THEME_ICONS: Readonly<Record<ThemeChoice, (props: object) => ReactNode>> = {
  system: (props) => <Screen {...props} size={20} />,
  light: (props) => <Sun {...props} size={20} />,
  dark: (props) => <Moon {...props} size={20} />,
};

/** The mark beside the current choice. */
function CheckIcon(props: object): ReactNode {
  return <Checkmark {...props} size={16} />;
}

/**
 * The Theme control: a header action that opens the three choices in a
 * popover. With `form`, each choice submits it; without, each sets the
 * provider's choice and closes the popover.
 */
function ThemeControl(props: { form: AppHeaderProps["themeForm"] }): ReactNode {
  const { form } = props;
  const state = useThemeChoice();
  const current = form?.current ?? state?.choice ?? "system";
  const menu = useId();
  const Icon = THEME_ICONS[current];
  const choices = THEME_CHOICES.map((choice) => {
    const selected = choice === current;
    const shared = {
      kind: "ghost" as const,
      size: "md" as const,
      className: "as-ds-theme-menu__choice",
      "aria-pressed": selected,
      ...(selected ? { renderIcon: CheckIcon } : {}),
    };
    return form === undefined ? (
      <Button
        key={choice}
        {...shared}
        type="button"
        popoverTarget={menu}
        popoverTargetAction="hide"
        onClick={() => state?.choose(choice)}
      >
        {THEME_CHOICE_LABELS[choice]}
      </Button>
    ) : (
      <Button key={choice} {...shared} type="submit" name="theme" value={choice}>
        {THEME_CHOICE_LABELS[choice]}
      </Button>
    );
  });
  return (
    <>
      {/* `popoverTarget` reaches the button through Carbon's rest props; its type lists only its own. */}
      <HeaderGlobalAction aria-label="Theme" tooltipAlignment="end" {...{ popoverTarget: menu }}>
        <Icon />
      </HeaderGlobalAction>
      <div id={menu} popover="auto" role="group" aria-label="Theme" className="as-ds-theme-menu">
        {form === undefined ? (
          choices
        ) : (
          <form method="post" action={form.action}>
            <input type="hidden" name="return" value={form.returnTo} />
            {choices}
          </form>
        )}
      </div>
    </>
  );
}

/** The count tones a tab takes. */
const COUNT_TONES = ["alert"] as const;

/** Carbon's tag type for each count tone; no tone is its gray tag. */
const COUNT_TAG_TYPE = { alert: "red" } as const satisfies Record<(typeof COUNT_TONES)[number], string>;

/** Refuses a tab whose tone is not one of `COUNT_TONES`, which would draw no colour of its own. */
function refuseUnknownTones(tabs: readonly AppHeaderTab[], prop: string): void {
  for (const tab of tabs) if (tab.tone !== undefined) oneOf("AppHeader", `${prop}[].tone`, COUNT_TONES, tab.tone);
}

function TabItems(props: { tabs: readonly AppHeaderTab[] }): ReactNode {
  return props.tabs.map((tab) => (
    <HeaderMenuItem key={tab.href} href={tab.href} aria-current={tab.current === true ? "page" : undefined}>
      {tab.label}
      {tab.count === undefined ? null : (
        <Tag as="span" size="sm" type={tab.tone === undefined ? "gray" : COUNT_TAG_TYPE[tab.tone]} className="as-ds-app-header__count">
          {tab.count}
        </Tag>
      )}
      {tab.count === undefined || tab.countLabel === undefined ? null : (
        <span className="cds--visually-hidden">{` ${tab.countLabel}`}</span>
      )}
    </HeaderMenuItem>
  ));
}

/** What closing the side menu needs of a click inside it; the DOM event in a browser. */
interface MenuClick {
  target: { closest?(selectors: string): unknown } | null;
  currentTarget: { hidePopover(): void };
}

/**
 * The side menu below Carbon's `lg`: Carbon's `HeaderMenuButton` opening its
 * `SideNav`, the tabs through `SideNavHeaderItems` and Sign out under them,
 * as Carbon's responsive UI Shell lays them out. The side nav is an HTML
 * `popover` the button targets, so it opens and light-dismisses with no
 * script, as the Theme control does; Sign out submits the bar's own form by
 * its id. A link clicked in a client bundle navigates in place, so the menu
 * closes on it.
 */
function SideMenu(props: { tabs: readonly AppHeaderTab[]; signOutForm: string | undefined }): ReactNode {
  const { tabs, signOutForm } = props;
  const menu = useId();
  return (
    <>
      {/* `popoverTarget` reaches the button through Carbon's rest props; its type lists only its own. */}
      <HeaderMenuButton aria-label="Menu" {...{ popoverTarget: menu }} />
      <div
        id={menu}
        popover="auto"
        className="as-ds-app-header__menu"
        onClick={(event) => {
          const click = event as unknown as MenuClick;
          if (click.target?.closest?.("a") != null) click.currentTarget.hidePopover();
        }}
      >
        <SideNav aria-label="Menu" expanded isFixedNav>
          <SideNavItems>
            {tabs.length === 0 ? null : (
              <SideNavHeaderItems hasDivider={signOutForm !== undefined}>
                <TabItems tabs={tabs} />
              </SideNavHeaderItems>
            )}
            {signOutForm === undefined ? null : (
              // `form` reaches the button through Carbon's rest props; its type lists an anchor's.
              <SideNavLink as="button" className="as-ds-app-header__menu-sign-out" {...{ type: "submit", form: signOutForm }}>
                Sign out
              </SideNavLink>
            )}
          </SideNavItems>
        </SideNav>
      </div>
    </>
  );
}

/** What moving through the More menu needs of a key press; the DOM event in a browser. */
interface MenuKey {
  key: string;
  target: unknown;
  currentTarget: { querySelector(selectors: string): MenuLink | null; querySelectorAll(selectors: string): Iterable<MenuLink> };
  preventDefault(): void;
}

interface MenuLink {
  focus(): void;
  click(): void;
  getAttribute(name: string): string | null;
}

/**
 * The arrow keys on the More menu, beside Carbon's own Enter, Space and
 * Escape: on More, ArrowDown opens the menu, and once it is open moves to its
 * first tab (ArrowUp to its last); on a tab inside, the arrows move to the
 * next or previous one, round the ends.
 */
function moveInMenu(event: MenuKey): void {
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
  const title = event.currentTarget.querySelector(":scope > a");
  const items = [...event.currentTarget.querySelectorAll(":scope > ul a")];
  if (title === null || items.length === 0) return;
  const down = event.key === "ArrowDown";
  event.preventDefault();
  if (event.target === title) {
    // Carbon's menu opens on a click of its title; its open state is its own.
    if (title.getAttribute("aria-expanded") !== "true") {
      if (down) title.click();
    } else {
      (down ? items[0] : items.at(-1))?.focus();
    }
    return;
  }
  const at = items.findIndex((item) => item === event.target);
  if (at !== -1) items[(at + (down ? 1 : items.length - 1)) % items.length]?.focus();
}

/**
 * More: the top tabs that do not fit the bar, in order, in Carbon's
 * `HeaderMenu` at the end of the tab row. Each keeps its count and tone, and
 * the current one its `aria-current="page"`, while More carries Carbon's
 * current underline. Carbon's menu opens on a click, Enter or Space and
 * closes on Escape, focus going back to More, or when focus leaves it.
 */
function MoreMenu(props: { tabs: readonly AppHeaderTab[] }): ReactNode {
  const { tabs } = props;
  return (
    <HeaderMenu
      aria-label="More"
      menuLinkName="More"
      className="as-ds-app-header__more"
      isActive={tabs.some((tab) => tab.current === true)}
      onKeyDown={(event) => moveInMenu(event as unknown as MenuKey)}
    >
      <TabItems tabs={tabs} />
    </HeaderMenu>
  );
}

/** The members of the tab row fitting reads; the DOM's in a browser. */
interface FitBox {
  getBoundingClientRect(): { width: number };
}

interface FitRow extends FitBox {
  clientWidth: number;
  querySelector(selectors: string): FitBox | null;
  querySelectorAll(selectors: string): Iterable<FitBox>;
  ownerDocument: { defaultView: FitView | null };
}

interface FitView {
  ResizeObserver?: new (report: () => void) => { observe(node: FitBox): void; disconnect(): void };
  getComputedStyle(node: FitRow): { paddingInlineStart: string };
}

/** Whether the tab row can be fitted: a browser with `ResizeObserver`. A server render is not one. */
const canFit = (): boolean => typeof (globalThis as { ResizeObserver?: unknown }).ResizeObserver === "function";
const cannotFit = (): boolean => false;
const noSubscription = (): (() => void) => () => undefined;

/**
 * How many tabs, from the first, fit `room` px: all of them when their
 * widths do, else as many as fit beside More's.
 */
function tabsThatFit(widths: readonly number[], more: number, room: number): number {
  // Layout widths are fractional; a hundredth of a pixel is rounding, not overflow.
  const fits = (width: number): boolean => width <= room + 0.01;
  if (fits(widths.reduce((sum, width) => sum + width, 0))) return widths.length;
  let used = more;
  let shown = 0;
  for (const width of widths) {
    if (!fits(used + width)) break;
    used += width;
    shown += 1;
  }
  return shown;
}

/**
 * The top tab row fitted to its room in the bar, in a browser with
 * `ResizeObserver`: `fitted` is true there, and `shown` is how many tabs, in
 * order, the row holds, the rest going into More. The room is the bar's
 * width less the brand's and the right side's, which the row takes whole
 * (`styles.scss`), so it does not follow the tabs in it. Each tab's width is
 * read from a hidden copy of the row, every tab and More in it, kept in the
 * row (`as-ds-app-header__measure`). Both are read before paint and again
 * when either resizes: the window, the right side, a webfont that loads, a
 * label or a count that changes. A row with no width (below lg, where the
 * tabs are in the side menu) is not read.
 *
 * A server render, and a page whose script never runs, draws every tab in
 * the row, which scrolls sideways on its own (`styles.scss`).
 */
function useTabFit(root: RefObject<HTMLDivElement | null>, tabsKey: string): { fitted: boolean; shown: number | null } {
  const fitted = useSyncExternalStore(noSubscription, canFit, cannotFit);
  const [shown, setShown] = useState<number | null>(null);
  useLayoutEffect(() => {
    const row = (root.current as unknown as FitRow | null)?.querySelector(".as-ds-app-header__tabs") as FitRow | null | undefined;
    const copy = row?.querySelector(".as-ds-app-header__measure > ul");
    const view = row?.ownerDocument.defaultView;
    if (!fitted || row === null || row === undefined || copy === null || copy === undefined || typeof view?.ResizeObserver !== "function") {
      return undefined;
    }
    const measure = (): void => {
      if (row.clientWidth === 0) return;
      const widths = [...row.querySelectorAll(".as-ds-app-header__measure > ul > li")].map((item) => item.getBoundingClientRect().width);
      const more = widths.pop() ?? 0;
      const room = row.clientWidth - Number.parseFloat(view.getComputedStyle(row).paddingInlineStart);
      setShown(tabsThatFit(widths, more, room));
    };
    measure();
    const resized = new view.ResizeObserver(measure);
    resized.observe(row);
    resized.observe(copy);
    return () => {
      resized.disconnect();
    };
  }, [root, fitted, tabsKey]);
  return { fitted, shown };
}

/** What showing the current tabs needs of the header's root; the DOM element in a browser. */
interface TabRowsRoot {
  querySelectorAll(selectors: string): Iterable<{ scrollIntoView(options: { block: "nearest"; inline: "nearest" }): void }>;
}

/** The current tab of each row inside `root`, scrolled the least way that shows it. */
function showCurrentTabs(root: TabRowsRoot): void {
  for (const tab of root.querySelectorAll('.cds--header__nav [aria-current="page"]')) {
    tab.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
}

/** The largest descent a logo may name, half its 16 px height. */
const MAX_LOGO_DESCENT = 8;

/**
 * The logo's descent in half pixels, the step `styles.scss` has a class for:
 * the pages' `style-src 'self'` refuses a `style` attribute, so the offset is
 * one of seventeen classes, not an inline length.
 */
function logoDescentStep(descent: number | undefined): number | undefined {
  if (descent === undefined) return undefined;
  if (typeof descent !== "number" || !Number.isFinite(descent) || descent < 0 || descent > MAX_LOGO_DESCENT) {
    throw new DesignSystemRefusal(`AppHeader: brand.logoDescent must be a number of px from 0 to ${MAX_LOGO_DESCENT}.`);
  }
  return Math.round(descent * 2);
}

export function AppHeader(props: AppHeaderProps): ReactNode {
  refuseEscapeHatches("AppHeader", props);
  const { brand, tabs = [], subTabs = [], marker, actions, settingsHref, signOutAction, themeForm, compactName = "ellipsis" } = props;
  const name = brand.name.toLowerCase();
  const descent = brand.logoSrc === undefined ? undefined : logoDescentStep(brand.logoDescent);
  if (compactName !== "ellipsis" && compactName !== "hide") {
    throw new DesignSystemRefusal(`AppHeader: compactName is "ellipsis" or "hide". Received ${String(compactName)}.`);
  }
  if (compactName === "hide" && brand.logoSrc === undefined) {
    throw new DesignSystemRefusal('AppHeader: compactName "hide" takes a brand.logoSrc: below 480px the link would show nothing.');
  }
  const brandClass = [
    "as-ds-app-header__brand",
    ...(descent === undefined ? [] : ["as-ds-app-header__brand--baseline"]),
    ...(compactName === "hide" ? ["as-ds-app-header__brand--compact-hide"] : []),
  ].join(" ");
  refuseUnknownTones(tabs, "tabs");
  refuseUnknownTones(subTabs, "subTabs");
  const root = useRef<HTMLDivElement>(null);
  const tabsKey = JSON.stringify(tabs.map((tab) => [tab.href, tab.label, tab.count]));
  const { fitted, shown } = useTabFit(root, tabsKey);
  const barTabs = shown === null ? tabs : tabs.slice(0, shown);
  const moreTabs = shown === null ? [] : tabs.slice(shown);
  const currentTab = tabs.find((tab) => tab.current === true)?.href;
  const currentSubTab = subTabs.find((tab) => tab.current === true)?.href;
  const signOutId = useId();
  const signOutForm = signOutAction === undefined ? undefined : signOutId;
  useEffect(() => {
    const element = root.current as unknown as TabRowsRoot | null;
    if (element !== null) showCurrentTabs(element);
  }, [currentTab, currentSubTab]);
  return (
    <div className="as-ds-app-header" ref={root}>
      <Header aria-label={name} data-floating-menu-container>
        {tabs.length === 0 && signOutForm === undefined ? null : <SideMenu tabs={tabs} signOutForm={signOutForm} />}
        <HeaderName href={brand.href} prefix="" className={brandClass}>
          {brand.logoSrc === undefined ? null : (
            <img className={descent === undefined ? "as-ds-app-header__logo" : `as-ds-app-header__logo as-ds-app-header__logo--descent-${descent}`} src={brand.logoSrc} alt="" height={16} width={brand.logoWidth} />
          )}
          <span className="as-ds-app-header__name">{name}</span>
        </HeaderName>
        {tabs.length === 0 ? null : (
          <HeaderNavigation
            aria-label="Sections"
            className={[
              "as-ds-app-header__tabs",
              ...(fitted ? ["as-ds-app-header__tabs--fitted"] : []),
              ...(shown === 0 ? ["as-ds-app-header__tabs--more-only"] : []),
            ].join(" ")}
          >
            <TabItems tabs={barTabs} />
            {moreTabs.length === 0 ? null : <MoreMenu tabs={moreTabs} />}
            {fitted ? (
              // The row's tabs and More as they draw in the bar, hidden, out of the
              // tab order and the accessibility tree, for `useTabFit` to read.
              <li className="as-ds-app-header__measure" aria-hidden="true" inert>
                <ul className="cds--header__menu-bar">
                  <TabItems tabs={tabs.map((tab) => ({ ...tab, current: false }))} />
                  <HeaderMenu aria-label="More" menuLinkName="More">
                    {null}
                  </HeaderMenu>
                </ul>
              </li>
            ) : null}
          </HeaderNavigation>
        )}
        <HeaderGlobalBar>
          {marker === undefined ? null : <div className="as-ds-app-header__marker">{marker}</div>}
          {actions}
          {settingsHref === undefined ? null : (
            <Button
              className="cds--header__action"
              href={settingsHref}
              kind="ghost"
              size="lg"
              hasIconOnly
              renderIcon={GearIcon}
              iconDescription="Settings"
              tooltipPosition="bottom"
              tooltipAlignment="end"
            />
          )}
          <ThemeControl form={themeForm} />
          {signOutAction === undefined ? null : (
            <form id={signOutForm} className="as-ds-app-header__sign-out" method="post" action={signOutAction} onSubmit={endSession}>
              <Button kind="ghost" size="lg" type="submit">
                Sign out
              </Button>
            </form>
          )}
        </HeaderGlobalBar>
      </Header>
      {subTabs.length === 0 ? null : (
        <HeaderNavigation aria-label="Pages" className="as-ds-app-header__sub-tabs">
          <TabItems tabs={subTabs} />
        </HeaderNavigation>
      )}
    </div>
  );
}
