/**
 * The design system's public surface: only what Carbon does not ship. Apps
 * import Carbon components from `@carbon/react` directly (`DSN-01`, `DSN-14`);
 * anything added here must say why Carbon lacks it.
 *
 * The stylesheet is not imported here, so the package does not choose the
 * consumer's bundler: `import "@yourfriendaaron/design-system/styles.scss";`
 */

export { DesignSystemProvider } from "./theme.js";
export type { DesignSystemProviderProps } from "./theme.js";
export { CARBON_THEMES, themePair } from "./theme-config.js";
export type { CarbonTheme, DesignSystemConfig } from "./theme-config.js";
export {
  THEME_CHOICES,
  THEME_CHOICE_LABELS,
  THEME_CHOICE_STORAGE_KEY,
  THEME_FADE_CLASS,
  ThemeChoiceProvider,
  isThemeChoice,
  useThemeChoice,
  type ThemeChoice,
  type ThemeChoiceProviderProps,
  type ThemeChoiceState,
} from "./theme-choice.js";

export {
  AgentDisclosure,
  AgentLabel,
  type AgentDisclosureProps,
  type AgentLabelProps,
  type AgentReasoning,
  type AgentSource,
} from "./disclosure.js";

export {
  DiagnosticIdentifier,
  type DiagnosticBehaviour,
  type DiagnosticIdentifierConfig,
  type DiagnosticIdentifierProps,
  type DiagnosticRoute,
} from "./diagnostic-identifier.js";

export {
  SCREEN_STATES,
  ScreenState,
  type ScreenStateDescriptor,
  type ScreenStateKind,
  type ScreenStateProps,
} from "./states.js";

export {
  errorCodes,
  errorSentences,
  screenStateForRefusal,
  sentenceForCode,
  stateByCode,
  stateForCode,
  type ErrorCode,
  type RefusalScreenState,
  type ScreenRefusal,
} from "./error-codes.js";

export { auditRecordUrl } from "./audit-link.js";

export { DesignSystemRefusal } from "./refusals.js";

export { DEFAULT_PAGE_SIZE, PAGE_SIZES } from "./pagination.js";

export {
  TWO_STEP_GUARD_MS,
  TWO_STEP_WINDOW_MS,
  createTwoStepConfirm,
  useTwoStepConfirm,
  type TwoStepClock,
  type TwoStepConfirm,
  type TwoStepConfirmCopy,
  type TwoStepConfirmMachine,
  type TwoStepConfirmOptions,
  type TwoStepPress,
} from "./two-step-confirm.js";

export { useScrollLock } from "./overlay.js";
export { usePresence, type Presence, type PresenceOptions } from "./presence.js";
export {
  RecordModal,
  RecordSidePanel,
  type RecordModalProps,
  type RecordSidePanelProps,
} from "./record-overlays.js";
export { Collapse, type CollapseProps } from "./collapse.js";

export {
  METRIC_CHART_KINDS,
  METRIC_CHART_SIZES,
  METRIC_VIEWS,
  MetricChart,
  type MetricChartKind,
  type MetricChartProps,
  type MetricChartSize,
  type MetricShown,
  type MetricView,
} from "./metric-chart.js";

export { StatTile, type StatTileProps } from "./stat-tile.js";

export { Sparkline, type SparklineProps } from "./sparkline.js";

export { FilterBar, type AppliedFilter, type FilterBarProps } from "./filter-bar.js";

export { BarList, type BarListItem, type BarListProps } from "./bar-list.js";

export { KeyNumberStrip, type KeyNumberStripProps } from "./key-number-strip.js";

export { TitledTile, type TitledTileProps } from "./titled-tile.js";

export {
  PAGE_SECONDARY_ACTIONS_MAX,
  PageTemplate,
  type PageAction,
  type PageCrumb,
  type PageStatus,
  type PageTab,
  type PageTemplateProps,
} from "./page-template.js";

export { AppHeader, type AppHeaderProps, type AppHeaderTab } from "./app-header.js";

export { SideNavHeaderItems, type SideNavHeaderItemsProps } from "./side-nav-header-items.js";

export { SettingsPage, type SettingsPageProps } from "./settings-page.js";

export {
  DASHBOARD_PANELS_LIMIT,
  Dashboard,
  type DashboardDescribed,
  type DashboardDescribedPanel,
  type DashboardDescription,
  type DashboardPanelCopy,
  type DashboardPanelShown,
  type DashboardProps,
  type DashboardRefusal,
  refusalState,
} from "./dashboard.js";

export { METRIC_TONES } from "./metric-rows.js";
export type { MetricDimensionLabels, MetricEmptyCopy, MetricFormat, MetricTone } from "./metric-rows.js";

export { createFieldStore, useFieldValue, type FieldStore } from "./field-store.js";

export {
  pollWhenVisible,
  type PollControl,
  type PollDocument,
  type PollOptions,
  type PollResult,
  type PollTarget,
} from "./poll.js";

export { useFocusOnceRendered, type FocusOnceRendered } from "./focus.js";

export {
  ANNOUNCE_CLEAR_MS,
  ANNOUNCE_HOLD_MS,
  AnnouncerProvider,
  Toast,
  useAnnounce,
  type AnnouncerProviderProps,
  type ToastAction,
  type ToastProps,
} from "./announce.js";

export { TokenInput, type TokenInputProps } from "./token-input.js";

export {
  AgentProse,
  ExternalText,
  unwrapExternal,
  type AgentProseProps,
  type ExternalTextProps,
  type HeadingLevel,
} from "./agent-text.js";

export {
  APPROVAL_STATES,
  ApprovalCard,
  type ApprovalCardProps,
  type ApprovalState,
} from "./approval-card.js";

export {
  AgentSurface,
  BASE_RENDERERS,
  BASE_RENDERER_CATALOG,
  createRendererCatalog,
  defineSurfaceRenderer,
  type AgentSurfaceProps,
  type RendererCatalog,
  type SurfaceRenderer,
  type SurfaceRenderKit,
} from "./agent-surface.js";

export {
  STREAMING_STATUSES,
  StreamingReply,
  type StreamingReplyProps,
  type StreamingStatus,
} from "./streaming-reply.js";

export { DIFF_CONTEXT_LINES, DiffView, type DiffViewProps } from "./diff-view.js";
export { diffLines, type DiffLine, type DiffLineKind } from "./diff.js";

export {
  ZoneProvider,
  formatInZone,
  formatRangeInZone,
  useZone,
  type ZoneFormatOptions,
  type ZoneProviderProps,
} from "./zone.js";
