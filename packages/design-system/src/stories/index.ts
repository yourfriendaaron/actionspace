/**
 * `@yourfriendaaron/design-system/stories`: what an adopter's story gate and
 * export battery take from the package, so a new component export arrives
 * with its stories, its minimal props and its baselines, and needs no
 * hand-written entry. The paths are `./stories/location` (Node only).
 *
 * A separate export from `.`: nothing an app imports reaches it, so no story
 * enters an app's eager bundle (`DSN-28`).
 */

import type { FunctionComponent, ReactNode } from "react";

import type { AgentProseProps, ExternalTextProps } from "../agent-text.js";
import { AnnouncerProvider, type AnnouncerProviderProps, type ToastProps } from "../announce.js";
import type { AgentSurfaceProps } from "../agent-surface.js";
import type { AppHeaderProps } from "../app-header.js";
import type { ApprovalCardProps } from "../approval-card.js";
import type { DashboardProps } from "../dashboard.js";
import type { DiagnosticIdentifierProps } from "../diagnostic-identifier.js";
import type { DiffViewProps } from "../diff-view.js";
import type { AgentDisclosureProps, AgentLabelProps } from "../disclosure.js";
import type { MetricChartProps } from "../metric-chart.js";
import type { StatTileProps } from "../stat-tile.js";
import type { KeyNumberStripProps } from "../key-number-strip.js";
import type { PageTemplateProps } from "../page-template.js";
import type { TitledTileProps } from "../titled-tile.js";
import type { SparklineProps } from "../sparkline.js";
import type { FilterBarProps } from "../filter-bar.js";
import type { BarListProps } from "../bar-list.js";
import type { SettingsPageProps } from "../settings-page.js";
import type { SideNavHeaderItemsProps } from "../side-nav-header-items.js";
import type { ScreenStateProps } from "../states.js";
import type { StreamingReplyProps } from "../streaming-reply.js";
import type { RecordModalProps, RecordSidePanelProps } from "../record-overlays.js";
import type { CollapseProps } from "../collapse.js";
import type { DesignSystemProviderProps } from "../theme.js";
import type { ThemeChoiceProviderProps } from "../theme-choice.js";
import type { CarbonTheme } from "../theme-config.js";
import type { TokenInputProps } from "../token-input.js";
import type { ZoneProviderProps } from "../zone.js";

/**
 * The themes every shipped story has a baseline in: this package's worked
 * pair (`white`, `g100`) and the `g10` light theme an adopter may choose
 * instead (`design-system-runsheet.md` Stage 0).
 */
export const BASELINE_THEMES: readonly CarbonTheme[] = ["white", "g10", "g100"];

/**
 * The Storybook tag on a shipped story that has no baseline of its own: it
 * renders the same markup as a kept story (a component that hands a state to
 * `ScreenState`), so that story's baseline holds its pixels. The tag reaches
 * `index.json`'s `tags`, where a visual loop reads it to skip the screenshot
 * and keep every other check on the story.
 */
export const NO_BASELINE_TAG = "no-baseline";

/** A realistic id: the shape `AUD-07` threads and `ERR-02` returns. */
const CORRELATION_ID = "cor_01HQX9K3M2N4P5R6S7T8V9W0X1";

const METRIC = {
  label: "Overdue invoices",
  unit: "invoices",
  better: "down",
  definition: { text: "Unpaid invoices past their due date.", owner: "Finance operations", version: 1 },
  as_of: "2026-11-04T09:30:00.000Z",
  visibility: "asker",
  value: 3,
  previous: 4,
  series: [{ bucket: "2026-10-01", value: 3 }],
} as const satisfies NonNullable<StatTileProps["result"]>;

const METRIC_EMPTY = { of: "overdue invoices", firstStep: "An unpaid invoice past its due date counts here." };

/**
 * One minimal valid props bag per exported component, the subject an export
 * battery renders and then spreads a refused prop into. Each entry is checked
 * against the component's own props type.
 */
export const MINIMAL_PROPS = {
  AgentLabel: {} satisfies AgentLabelProps,
  AgentDisclosure: {
    decision: "Approved it",
    reason: "It met the rule.",
    correlationId: CORRELATION_ID,
  } satisfies AgentDisclosureProps,
  DesignSystemProvider: { children: "content" } satisfies DesignSystemProviderProps,
  ScreenState: { state: { kind: "loading" } } satisfies ScreenStateProps,
  DiagnosticIdentifier: {
    value: CORRELATION_ID,
    config: { label: "correlation id", behaviour: { mode: "elided" } },
  } satisfies DiagnosticIdentifierProps,
  MetricChart: {
    kind: "line",
    grain: "month",
    empty: METRIC_EMPTY,
    result: METRIC,
    timeZone: "UTC",
  } satisfies MetricChartProps,
  StatTile: { empty: METRIC_EMPTY, result: METRIC, timeZone: "UTC" } satisfies StatTileProps,
  Dashboard: {
    description: {
      name: "billing_overview",
      title: "Billing overview",
      summary: "What is owed and what is late.",
      panels: [
        {
          metric: "overdue_invoices",
          label: METRIC.label,
          definition: METRIC.definition,
          view: "tile",
          input: { grain: "month" },
        },
      ],
    },
    panels: [{ result: METRIC }],
    copy: { overdue_invoices: { empty: METRIC_EMPTY } },
    timeZone: "UTC",
  } satisfies DashboardProps,
  AnnouncerProvider: { children: "content" } satisfies AnnouncerProviderProps,
  Toast: { kind: "success", title: "Invoice sent." } satisfies ToastProps,
  TokenInput: {
    id: "to",
    labelText: "To",
    tokens: ["ada@example.com"],
    onChange: () => {},
  } satisfies TokenInputProps,
  ZoneProvider: { timeZone: "UTC", children: "content" } satisfies ZoneProviderProps,
  ThemeChoiceProvider: { children: "content" } satisfies ThemeChoiceProviderProps,
  ExternalText: { text: "Hello" } satisfies ExternalTextProps,
  AgentProse: { text: "**Hello**" } satisfies AgentProseProps,
  AppHeader: { brand: { name: "os", href: "/" } } satisfies AppHeaderProps,
  SideNavHeaderItems: { children: "content" } satisfies SideNavHeaderItemsProps,
  SettingsPage: { title: "Settings", you: "content" } satisfies SettingsPageProps,
  PageTemplate: { title: "Billing overview", children: "content" } satisfies PageTemplateProps,
  TitledTile: { title: "Invoiced amount", children: "content" } satisfies TitledTileProps,
  KeyNumberStrip: { children: "content" } satisfies KeyNumberStripProps,
  Sparkline: { result: METRIC } satisfies SparklineProps,
  FilterBar: { label: "Invoice filters", children: "content" } satisfies FilterBarProps,
  BarList: {
    label: "Customers by overdue amount",
    items: [{ id: "acme", label: "Acme", value: 3 }],
    empty: METRIC_EMPTY,
  } satisfies BarListProps,
  ApprovalCard: {
    title: "Send this reply to 3 people",
    consequence: "Ada, Alan and Grace receive the reply from your address.",
    approveLabel: "Send reply",
    denyLabel: "Don't send",
    state: "pending",
    onApprove: () => {},
    onDeny: () => {},
  } satisfies ApprovalCardProps,
  AgentSurface: {
    messages: [{
      version: "1.0",
      createSurface: {
        surfaceId: "isf_0123456789abcdef0123456789abcdef",
        catalogId: "actionspace:interactions/1",
        components: [{ id: "root", component: "Text", text: "Which message did you mean?" }],
        dataModel: { answer: {} },
      },
    }],
    onAction: () => {},
  } satisfies AgentSurfaceProps,
  StreamingReply: { text: "Hello", status: "streaming", label: "Draft reply" } satisfies StreamingReplyProps,
  DiffView: { before: "Room 4B", after: "Room 2A", label: "Event location" } satisfies DiffViewProps,
  RecordModal: {
    value: { name: "Ada Lovelace" },
    modalHeading: (person: { name: string }) => person.name,
    passiveModal: true,
    children: (person: { name: string }) => person.name,
  } satisfies RecordModalProps<{ name: string }>,
  RecordSidePanel: {
    value: { name: "Ada Lovelace" },
    heading: (person: { name: string }) => person.name,
    children: (person: { name: string }) => person.name,
    onRequestClose: () => {},
  } satisfies RecordSidePanelProps<{ name: string }>,
  Collapse: { id: "payment-terms", open: true, children: "Net 30" } satisfies CollapseProps,
} as const;

/** The name of each component the package root exports. */
export type ComponentExport = keyof typeof MINIMAL_PROPS;

/**
 * The provider a component speaks through, which a battery renders it inside
 * as an app does: a `Toast`, an `ApprovalCard` or a `StreamingReply` outside
 * `AnnouncerProvider` is refused.
 */
export const RENDERED_WITHIN: Readonly<Partial<Record<ComponentExport, FunctionComponent<{ children?: ReactNode }>>>> = {
  Toast: AnnouncerProvider as FunctionComponent<{ children?: ReactNode }>,
  ApprovalCard: AnnouncerProvider as FunctionComponent<{ children?: ReactNode }>,
  StreamingReply: AnnouncerProvider as FunctionComponent<{ children?: ReactNode }>,
  AgentSurface: AnnouncerProvider as FunctionComponent<{ children?: ReactNode }>,
};
