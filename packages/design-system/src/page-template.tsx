/**
 * `PageTemplate`: the frame a page's content sits in, under the `AppHeader`.
 * Carbon's own page header (`preview__PageHeader`) is deprecated in
 * `@carbon/react` and lives on in `@carbon/ibm-products`, which this package
 * does not take on, so this composes the same parts from `@carbon/react`
 * (`DSN-14`): `Breadcrumb`, `Heading`, `Tag`, `Button` and `Tabs`.
 *
 * - Top to bottom: the breadcrumb as real links (`DSN-08`) to the page's
 *   ancestors, with no trailing slash since the title names the page, the page's
 *   identity (its title, with an optional status mark beside it, never a
 *   label above it), its summary in one quiet line, then its tabs.
 * - Page actions sit together at the top right, in line with the title: at
 *   most one filled button (the primary action), the others Carbon's
 *   tertiary, every button one width (the widest label's), side by side and
 *   stacked alike. More than two secondary actions is refused: they belong in the
 *   content they act on.
 * - Tabs carry an optional count beside the label, read with `countLabel` by
 *   a screen reader, as `AppHeader`'s tabs do. Each tab owns its panel; with
 *   no tabs, the page's content is `children`.
 * - The title is a Carbon `Heading`, so its level follows the `Section` the
 *   page renders in: an `h1` with none.
 * - Every block sits on Carbon's `Grid`, so the breadcrumb, the title, the
 *   tabs and a `Dashboard` below share one left edge. A tab panel's content
 *   steps back over Carbon's panel padding, so a `Grid` in it lays out exactly
 *   as the header's does.
 */

import { Breadcrumb, BreadcrumbItem, Button, Column, Grid, Heading, Stack, Tab, TabList, TabPanel, TabPanels, Tabs, Tag } from "@carbon/react";
import type { ReactNode } from "react";

import { DesignSystemRefusal, refuseEscapeHatches } from "./refusals.js";

/** One crumb: a link to a page above this one. */
export interface PageCrumb {
  label: string;
  href: string;
}

/** A page action: a link (`href`) or a button (`onClick`). */
export interface PageAction {
  label: string;
  href?: string;
  onClick?: () => void;
}

/** One tab: its label, an optional count and the panel it shows. */
export interface PageTab {
  label: string;
  /** A number shown beside the label, such as the records the tab lists. */
  count?: number;
  /** What the count counts, read after it by a screen reader and not shown. */
  countLabel?: string;
  panel: ReactNode;
}

/** The page's state in one mark beside its title: good news, bad news or neither. */
export interface PageStatus {
  label: string;
  outcome: "good" | "bad" | "neutral";
}

export interface PageTemplateProps {
  title: string;
  /** The pages above this one, outermost first; the page itself is not a crumb. */
  breadcrumbs?: readonly PageCrumb[];
  status?: PageStatus;
  /** One line under the title saying what the page answers. */
  summary?: string;
  /** The one filled button on the page. */
  primaryAction?: PageAction;
  /** At most two, drawn as Carbon's tertiary button, before the primary. */
  secondaryActions?: readonly PageAction[];
  /** The page's views; their panels are its content. */
  tabs?: readonly PageTab[];
  /** The tab shown first; defaults to the first. */
  defaultTab?: number;
  /** The page's content when it has no tabs. */
  children?: ReactNode;
  /**
   * The page's `FilterBar`, the last row of its header: on the header's
   * left edge, one step under the title, so what narrows every panel reads
   * as part of the page's identity rather than as one more panel.
   */
  filters?: ReactNode;
}

/** The most secondary actions a page header holds. */
export const PAGE_SECONDARY_ACTIONS_MAX = 2;

const STATUS_TAG = { good: "green", bad: "red", neutral: "gray" } as const;

function ActionButton(props: { action: PageAction; kind: "primary" | "tertiary" }): ReactNode {
  const { action, kind } = props;
  return action.href === undefined ? (
    <Button kind={kind} size="md" onClick={action.onClick}>
      {action.label}
    </Button>
  ) : (
    <Button kind={kind} size="md" href={action.href}>
      {action.label}
    </Button>
  );
}

/** A page's header (crumbs, identity, summary, actions) and its tabs or content. */
export function PageTemplate(props: PageTemplateProps): ReactNode {
  refuseEscapeHatches("PageTemplate", props);
  const { title, breadcrumbs = [], status, summary, primaryAction, secondaryActions = [], filters, tabs, defaultTab = 0, children } =
    props;
  if (secondaryActions.length > PAGE_SECONDARY_ACTIONS_MAX) {
    throw new DesignSystemRefusal(
      `<PageTemplate> was given ${String(secondaryActions.length)} secondary actions. A page header holds the primary ` +
        `action and at most ${String(PAGE_SECONDARY_ACTIONS_MAX)} others: put the rest in the content they act on.`,
    );
  }
  if ((tabs === undefined) === (children === undefined)) {
    throw new DesignSystemRefusal(
      "<PageTemplate> takes its content as `tabs` (each with its panel) or as `children`, exactly one of the two.",
    );
  }
  if (tabs?.length === 0) {
    throw new DesignSystemRefusal(
      "<PageTemplate> was given no tabs. A page with one view passes it as `children`; with none, it shows its empty state there.",
    );
  }
  if (tabs !== undefined && !(Number.isInteger(defaultTab) && defaultTab >= 0 && defaultTab < tabs.length)) {
    throw new DesignSystemRefusal(
      `<PageTemplate> was given defaultTab ${String(defaultTab)} for ${String(tabs.length)} tabs. ` +
        "Name a tab by its index, from 0.",
    );
  }
  const actions = primaryAction !== undefined || secondaryActions.length > 0;

  const header = (
    <Grid>
      <Column sm={4} md={8} lg={16}>
        <Stack gap={5}>
          {breadcrumbs.length === 0 ? null : (
            <Breadcrumb noTrailingSlash>
              {breadcrumbs.map((crumb) => (
                <BreadcrumbItem key={crumb.href} href={crumb.href}>
                  {crumb.label}
                </BreadcrumbItem>
              ))}
            </Breadcrumb>
          )}
          <div className="as-ds-page__identity-row">
            <div className="as-ds-page__identity">
              <Heading className="cds--type-heading-04">{title}</Heading>
              {status === undefined ? null : (
                <Tag type={STATUS_TAG[status.outcome]} size="md" data-outcome={status.outcome}>
                  {status.label}
                </Tag>
              )}
            </div>
            {actions ? (
              <div className="as-ds-page__actions" data-cf="page-actions">
                {secondaryActions.map((action) => (
                  <ActionButton key={action.label} action={action} kind="tertiary" />
                ))}
                {primaryAction === undefined ? null : <ActionButton action={primaryAction} kind="primary" />}
              </div>
            ) : null}
            {summary === undefined ? null : <p className="cds--type-body-01 as-ds-quiet as-ds-page__summary">{summary}</p>}
          </div>
          {filters}
        </Stack>
      </Column>
    </Grid>
  );

  return (
    <div className="as-ds-page" data-cf="page-template">
      {tabs === undefined ? (
        <Stack gap={7}>
          <div className="as-ds-page__header">{header}</div>
          {children}
        </Stack>
      ) : (
        <Tabs defaultSelectedIndex={defaultTab}>
          <div className="as-ds-page__header">
            <Stack gap={5}>
              {header}
              <Grid>
                <Column sm={4} md={8} lg={16}>
                  <TabList aria-label={`${title} views`}>
                    {tabs.map((tab) => (
                      <Tab key={tab.label}>
                        {tab.label}
                        {tab.count === undefined ? null : (
                          <>
                            <Tag as="span" type="gray" size="sm" className="as-ds-page__count">
                              {tab.count}
                            </Tag>
                            {tab.countLabel === undefined ? null : <span className="cds--visually-hidden"> {tab.countLabel}</span>}
                          </>
                        )}
                      </Tab>
                    ))}
                  </TabList>
                </Column>
              </Grid>
            </Stack>
          </div>
          <TabPanels>
            {tabs.map((tab) => (
              <TabPanel key={tab.label}>
                <div className="as-ds-page__panel">{tab.panel}</div>
              </TabPanel>
            ))}
          </TabPanels>
        </Tabs>
      )}
    </div>
  );
}
