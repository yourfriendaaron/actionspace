/**
 * The metrics example's overdue-invoices page, composed from `StatTile`,
 * `MetricChart` and Carbon (`DSN-14`): the period and grain, the count for the
 * period and its change, the chart by region one switch from the table, the
 * subscribe control and the reader's own subscriptions, each ended from its
 * row.
 *
 * The page shows what the example's calls return
 * (`packages/capability/src/examples/metrics/page.ts`) and decides nothing
 * (`DSN-10`): a number the subscribe control cannot take is the capability's
 * `invalid_input` issue shown on its field, and every other refusal is a
 * `ScreenState` by its code (`DSN-09`). It shows outcomes and the reader's own
 * choices, never how the numbers were got (`DSN-15`). Story data is
 * synthetic; each story is one state the page can be in.
 */

import { useState, type ReactNode } from "react";
import {
  Button,
  Column,
  Grid,
  Heading,
  InlineLoading,
  InlineNotification,
  RadioButton,
  RadioButtonGroup,
  Section,
  Select,
  SelectItem,
  Stack,
  StructuredListBody,
  StructuredListCell,
  StructuredListHead,
  StructuredListRow,
  StructuredListWrapper,
  Tag,
  TextInput,
} from "@carbon/react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import type { MetricGrain, MetricResult } from "@yourfriendaaron/capability";
import {
  PAGE_GRAINS,
  PAGE_GRAIN_LABELS,
  PAGE_HOURS,
  METRIC_PERIODS,
  PAGE_PERIOD_LABELS,
  describeSubscription,
  type MetricPresetPeriod,
  type PageRefusal,
  type PageSubscription,
  type SubscribeChoice,
} from "../../capability/src/examples/metrics/page.js";
import { screenStateForRefusal } from "./error-codes.js";
import { MetricChart, type MetricShown } from "./metric-chart.js";
import { StatTile } from "./stat-tile.js";
import { ScreenState, type ScreenStateDescriptor } from "./states.js";

const REGIONS: Record<string, string> = { emea: "EMEA", amer: "Americas", apac: "Asia Pacific" };
const DIMENSION = {
  name: "Region",
  label: (value: string | null): string => (value === null ? "No region" : (REGIONS[value] ?? "Other region")),
};
const EMPTY = {
  of: "overdue invoices",
  firstStep: "An invoice you work on counts here once its due date passes and it is not yet approved.",
};

/** Where the subscribe control is: the reader's choice, and what the last call came to. */
type SubscribeStatus =
  | { kind: "idle" }
  | { kind: "submitting" }
  | { kind: "subscribed"; subscription: PageSubscription }
  | { kind: "consent"; consent_url: string }
  | { kind: "refused"; refusal: PageRefusal };

interface OverdueInvoicesPageProps {
  period: MetricPresetPeriod;
  grain: MetricGrain;
  /** The metric's answer for the period, or the state the screen is in. */
  metric: MetricShown;
  /** The reader's own subscriptions, or the state the list is in. */
  subscriptions: { items: readonly PageSubscription[]; state?: never } | { state: ScreenStateDescriptor; items?: never };
  /** The control's starting choice. */
  choice: SubscribeChoice;
  status: SubscribeStatus;
  /** The reader's zone: a schedule's hour is read there. */
  timeZone: string;
  onPeriod?: (period: MetricPresetPeriod) => void;
  onGrain?: (grain: MetricGrain) => void;
  onSubscribe?: (choice: SubscribeChoice) => void;
  onEnd?: (subscription: PageSubscription) => void;
}

/** The reader's ask: told when the count crosses a number, or on a schedule at a local hour. */
function SubscribeControl(props: {
  choice: SubscribeChoice;
  status: SubscribeStatus;
  timeZone: string;
  onSubscribe?: (choice: SubscribeChoice) => void;
}): ReactNode {
  const [choice, setChoice] = useState<SubscribeChoice>(props.choice);
  const { status } = props;
  const issues = status.kind === "refused" ? (status.refusal.issues ?? []) : [];
  const issue = (path: string) => issues.find((i) => i.path === path)?.message;
  const fieldIssue = issues.length > 0;

  return (
    <Stack gap={5}>
      <h2 className="cds--type-heading-03">Tell me about overdue invoices</h2>
      <RadioButtonGroup
        legendText="When"
        name="subscribe-kind"
        orientation="vertical"
        valueSelected={choice.kind}
        onChange={(value) => {
          setChoice(value === "schedule" ? { kind: "schedule", every: "week", hour: 8 } : { kind: "threshold", direction: "above", value: "" });
        }}
      >
        <RadioButton id="subscribe-threshold" labelText="When this quarter's count crosses a number" value="threshold" />
        <RadioButton id="subscribe-schedule" labelText="On a schedule" value="schedule" />
      </RadioButtonGroup>
      {choice.kind === "threshold" ? (
        <Stack gap={5}>
          <Select
            id="subscribe-direction"
            labelText="Tell me when it goes"
            value={choice.direction}
            onChange={(e) => {
              setChoice({ ...choice, direction: e.target.value === "below" ? "below" : "above" });
            }}
          >
            <SelectItem value="above" text="Above" />
            <SelectItem value="below" text="Below" />
          </Select>
          <TextInput
            id="subscribe-value"
            labelText="Number of invoices"
            inputMode="decimal"
            value={choice.value}
            invalid={issue("trigger.value") !== undefined}
            invalidText={issue("trigger.value")}
            // Carbon names the message in `aria-errormessage` alone; this announces it too.
            {...(issue("trigger.value") === undefined ? {} : { "aria-describedby": "subscribe-value-error-msg" })}
            onChange={(e) => {
              setChoice({ ...choice, value: e.target.value });
            }}
          />
        </Stack>
      ) : (
        <Stack gap={5}>
          <Select
            id="subscribe-every"
            labelText="How often"
            value={choice.every}
            onChange={(e) => {
              const every = e.target.value === "day" ? "day" : e.target.value === "month" ? "month" : "week";
              setChoice({ ...choice, every });
            }}
          >
            <SelectItem value="day" text="Every day" />
            <SelectItem value="week" text="Every Monday" />
            <SelectItem value="month" text="On the 1st of the month" />
          </Select>
          <Select
            id="subscribe-hour"
            labelText={`At (${props.timeZone})`}
            value={String(choice.hour)}
            invalid={issue("trigger.hour") !== undefined}
            invalidText={issue("trigger.hour")}
            onChange={(e) => {
              setChoice({ ...choice, hour: Number(e.target.value) });
            }}
          >
            {PAGE_HOURS.map((hour) => (
              <SelectItem key={hour} value={String(hour)} text={`${String(hour).padStart(2, "0")}:00`} />
            ))}
          </Select>
        </Stack>
      )}
      {status.kind === "consent" ? (
        <Stack gap={4}>
          <InlineNotification
            kind="info"
            lowContrast
            hideCloseButton
            title="Billing needs your permission first"
            subtitle="To tell you while you are away, Billing reads this number for you. You grant that once, on your organisation's sign-in page."
          />
          <div>
            <Button kind="primary" href={status.consent_url}>
              Continue to grant permission
            </Button>
          </div>
        </Stack>
      ) : null}
      {status.kind === "subscribed" ? (
        <InlineNotification
          kind="success"
          lowContrast
          hideCloseButton
          title="Subscribed"
          subtitle={`${describeSubscription(status.subscription)}, you will get an email.`}
        />
      ) : null}
      {status.kind === "refused" && !fieldIssue ? <ScreenState state={screenStateForRefusal(status.refusal)} /> : null}
      {status.kind === "consent" ? null : (
        <div>
          {status.kind === "submitting" ? (
            <InlineLoading description="Subscribing" />
          ) : (
            <Button kind="primary" onClick={() => props.onSubscribe?.(choice)}>
              Subscribe
            </Button>
          )}
        </div>
      )}
    </Stack>
  );
}

const STATE_TAG = {
  armed: { type: "gray", text: "Watching" },
  crossed: { type: "magenta", text: "Past your number" },
  ended: { type: "outline", text: "Ended" },
} as const;

/** The reader's own subscriptions, each ended from its row. */
function SubscriptionList(props: Pick<OverdueInvoicesPageProps, "subscriptions" | "onEnd">): ReactNode {
  const { subscriptions } = props;
  return (
    <Stack gap={5}>
      <h2 className="cds--type-heading-03">Your subscriptions</h2>
      {subscriptions.state !== undefined ? (
        <ScreenState state={subscriptions.state} />
      ) : subscriptions.items.length === 0 ? (
        <ScreenState
          state={{ kind: "empty", of: "subscriptions", firstStep: "Choose when to be told above, then subscribe." }}
        />
      ) : (
        <StructuredListWrapper aria-label="Your subscriptions" isCondensed>
          <StructuredListHead>
            <StructuredListRow head>
              <StructuredListCell head>When you are told</StructuredListCell>
              <StructuredListCell head>Now</StructuredListCell>
              <StructuredListCell head>
                <span className="cds--visually-hidden">Actions</span>
              </StructuredListCell>
            </StructuredListRow>
          </StructuredListHead>
          <StructuredListBody>
            {subscriptions.items.map((s) => (
              <StructuredListRow key={s.id}>
                <StructuredListCell>{describeSubscription(s)}</StructuredListCell>
                <StructuredListCell>
                  <Tag type={STATE_TAG[s.state].type} size="md">
                    {STATE_TAG[s.state].text}
                  </Tag>
                </StructuredListCell>
                <StructuredListCell>
                  <Button kind="ghost" size="sm" onClick={() => props.onEnd?.(s)}>
                    End
                  </Button>
                </StructuredListCell>
              </StructuredListRow>
            ))}
          </StructuredListBody>
        </StructuredListWrapper>
      )}
    </Stack>
  );
}

/** The overdue-invoices page. Not exported: every named export of a story file is a story. */
function OverdueInvoicesPage(props: OverdueInvoicesPageProps): ReactNode {
  const shown = props.metric;
  return (
    <Grid>
      <Column sm={4} md={8} lg={16}>
        <Stack gap={6}>
          <Grid>
            <Column sm={4} md={8} lg={8}>
              <Section level={1}>
                <Heading>Overdue invoices</Heading>
              </Section>
            </Column>
            <Column sm={2} md={4} lg={4}>
              <Select
                id="metric-period"
                labelText="Period"
                value={props.period}
                onChange={(e) => {
                  const period = METRIC_PERIODS.find((p) => p === e.target.value);
                  if (period !== undefined) props.onPeriod?.(period);
                }}
              >
                {METRIC_PERIODS.map((p) => (
                  <SelectItem key={p} value={p} text={PAGE_PERIOD_LABELS[p]} />
                ))}
              </Select>
            </Column>
            <Column sm={2} md={4} lg={4}>
              <Select
                id="metric-grain"
                labelText="Show"
                value={props.grain}
                onChange={(e) => {
                  const grain = PAGE_GRAINS.find((g) => g === e.target.value);
                  if (grain !== undefined) props.onGrain?.(grain);
                }}
              >
                {PAGE_GRAINS.map((g) => (
                  <SelectItem key={g} value={g} text={PAGE_GRAIN_LABELS[g]} />
                ))}
              </Select>
            </Column>
          </Grid>
          <Grid>
            <Column sm={4} md={8} lg={10}>
              {shown.state !== undefined ? (
                <ScreenState state={shown.state} />
              ) : (
                <Stack gap={6}>
                  <StatTile result={shown.result} empty={EMPTY} locale="en-GB" timeZone={props.timeZone} />
                  <MetricChart kind="bar" result={shown.result} grain={props.grain} dimension={DIMENSION} empty={EMPTY} locale="en-GB" timeZone={props.timeZone} />
                </Stack>
              )}
            </Column>
            <Column sm={4} md={8} lg={6}>
              <Stack gap={6}>
                <SubscribeControl choice={props.choice} status={props.status} timeZone={props.timeZone} {...(props.onSubscribe === undefined ? {} : { onSubscribe: props.onSubscribe })} />
                <SubscriptionList subscriptions={props.subscriptions} {...(props.onEnd === undefined ? {} : { onEnd: props.onEnd })} />
              </Stack>
            </Column>
          </Grid>
        </Stack>
      </Column>
    </Grid>
  );
}

const meta = {
  component: OverdueInvoicesPage,
  title: "Metrics/OverdueInvoicesPage",
} satisfies Meta<typeof OverdueInvoicesPage>;

export default meta;
type Story = StoryObj<typeof meta>;

/** A realistic id: the shape `AUD-07` threads and `ERR-02` returns. */
const CORRELATION_ID = "cor_01HQX9K3M2N4P5R6S7T8V9W0X1";

/** Synthetic: this quarter by week and region, for a reader who works on invoices in all three. */
const THIS_QUARTER: MetricResult = {
  label: "Overdue invoices",
  unit: "invoices",
  better: "down",
  definition: {
    text: "Invoices not yet approved whose due date has passed, counted in the period their due date falls in.",
    owner: "Finance operations",
    version: 1,
  },
  as_of: "2026-11-04T09:30:00.000Z",
  visibility: "asker",
  value: 23,
  previous: 19,
  series: [
    { bucket: "2026-09-28", dimension: "emea", value: 2 },
    { bucket: "2026-09-28", dimension: "amer", value: 1 },
    { bucket: "2026-09-28", dimension: "apac", value: 1 },
    { bucket: "2026-10-05", dimension: "emea", value: 3 },
    { bucket: "2026-10-05", dimension: "amer", value: 2 },
    { bucket: "2026-10-05", dimension: "apac", value: 0 },
    { bucket: "2026-10-12", dimension: "emea", value: 2 },
    { bucket: "2026-10-12", dimension: "amer", value: 3 },
    { bucket: "2026-10-12", dimension: "apac", value: 1 },
    { bucket: "2026-10-19", dimension: "emea", value: 1 },
    { bucket: "2026-10-19", dimension: "amer", value: 2 },
    { bucket: "2026-10-19", dimension: "apac", value: 2 },
    { bucket: "2026-10-26", dimension: "emea", value: 1 },
    { bucket: "2026-10-26", dimension: "amer", value: 1 },
    { bucket: "2026-10-26", dimension: "apac", value: 1 },
  ],
};

/** The same period for a reader who works on EMEA's invoices alone: only that region is counted. */
const ONE_REGION: MetricResult = {
  ...THIS_QUARTER,
  value: 9,
  previous: 11,
  series: THIS_QUARTER.series.filter((row) => row.dimension === "emea"),
};

const WATCHING: PageSubscription = {
  id: "0b8e7f52-6d0e-4f3c-9a51-3f0f6f1d2a10",
  metric: "count_overdue_invoices",
  time_zone: "Europe/London",
  trigger: { kind: "threshold", direction: "above", value: 20 },
  state: "crossed",
  version: 3,
  ended_reason: null,
};
const WEEKLY: PageSubscription = {
  id: "5c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f",
  metric: "count_overdue_invoices",
  time_zone: "Europe/London",
  trigger: { kind: "schedule", every: "week", hour: 8 },
  state: "armed",
  version: 1,
  ended_reason: null,
};

const COMMON = {
  period: "this_quarter",
  grain: "week",
  timeZone: "Europe/London",
  metric: { result: THIS_QUARTER },
  subscriptions: { items: [] },
  choice: { kind: "threshold", direction: "above", value: "20" },
  status: { kind: "idle" },
} as const satisfies OverdueInvoicesPageProps;

/** metric-view: this quarter's count and its change, the chart by region, and no subscription yet. */
export const Overview: Story = { args: COMMON };

/** metric-visibility: a reader who sees one region gets that region's count alone. */
export const OneRegion: Story = { args: { ...COMMON, metric: { result: ONE_REGION } } };

export const Loading: Story = {
  args: { ...COMMON, metric: { state: { kind: "loading" } }, subscriptions: { state: { kind: "loading" } } },
};

/** No overdue invoice in the period: what would be here and how one comes to count. */
export const Empty: Story = {
  args: { ...COMMON, metric: { result: { ...THIS_QUARTER, value: 0, previous: 0, series: [] } } },
};

export const ErrorState: Story = {
  args: { ...COMMON, metric: { state: { kind: "error", correlationId: CORRELATION_ID } } },
};

export const Denied: Story = {
  args: {
    ...COMMON,
    metric: { state: { kind: "denied", detail: "Ask your billing administrator for access to invoices." } },
    subscriptions: { state: { kind: "denied", detail: "Ask your billing administrator for access to invoices." } },
  },
};

/** metric-subscribe, first visit: no stored consent, so the kernel's consent page comes first. */
export const ConsentNeeded: Story = {
  args: { ...COMMON, status: { kind: "consent", consent_url: "https://kernel.example/authorize?client_id=app_billing" } },
};

export const Subscribing: Story = { args: { ...COMMON, status: { kind: "submitting" } } };

/** metric-subscribe, done: the subscription is in the list, already past the number. */
export const Subscribed: Story = {
  args: { ...COMMON, status: { kind: "subscribed", subscription: WATCHING }, subscriptions: { items: [WATCHING, WEEKLY] } },
};

/** A schedule at a local hour, chosen instead of a number. */
export const Schedule: Story = {
  args: { ...COMMON, choice: { kind: "schedule", every: "week", hour: 8 }, subscriptions: { items: [WATCHING] } },
};

/** The capability refused the number: its issue, on its field. */
export const NumberRefused: Story = {
  args: {
    ...COMMON,
    choice: { kind: "threshold", direction: "above", value: "" },
    status: {
      kind: "refused",
      refusal: {
        status: 400,
        code: "invalid_input",
        detail: "The input is not valid.",
        correlation_id: CORRELATION_ID,
        issues: [{ path: "trigger.value", message: "Invalid input: expected number, received null" }],
      },
    },
  },
};

/** The app's own refusal: twenty subscriptions held already. */
export const LimitReached: Story = {
  args: {
    ...COMMON,
    status: {
      kind: "refused",
      refusal: {
        status: 422,
        code: "billing.metric_subscription_limit",
        detail: "You already hold 20 metric subscriptions on this app: end one first.",
        correlation_id: CORRELATION_ID,
      },
    },
    subscriptions: { items: [WATCHING, WEEKLY] },
  },
};
