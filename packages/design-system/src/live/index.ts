/**
 * `@yourfriendaaron/design-system/live`: the app's live layer. It keeps a
 * visible page's data current, moves it to a new build at a safe moment, and
 * rescues what the user has typed. It shows nothing (`DSN-15`).
 *
 * `createLiveClient` is the engine and the seam: any data layer adapts to its
 * `LiveQueryClient` slice. `LiveProvider` is its consumer for TanStack Query.
 * Both are held under semver: a change to the slice is a major.
 *
 * Import this entry only in a browser app: it needs React and TanStack Query,
 * both peer dependencies. The package's root entry stays free of both.
 */

export { LiveClientProvider, LiveProvider, useDraft, useHoldReload, useLiveFetch, useLiveNavigation } from "./provider.js";
export type { DraftHandle, LiveClientProviderProps, LiveProviderProps, MarkSaved } from "./provider.js";

/** The stable error code of the 426 refusal a caller may branch on. */
export { CLIENT_OUTDATED } from "./wire.js";

/** The engine an app with its own data hook drives through the `LiveQueryClient` slice. */
export { DEFAULT_READ_TIMEOUT_MS, createLiveClient } from "./client.js";
export type {
  LiveClient,
  LiveClientEvent,
  LiveClientListener,
  LiveClientOptions,
  LiveEvent,
  LiveEventListener,
  LiveEventTarget,
  LiveFetch,
  LiveListenerOptions,
  LiveQuery,
  LiveQueryClient,
  LiveQueryEvent,
} from "./client.js";
export type { DraftForm, DraftRegistry, DraftStorage } from "./drafts.js";
export type { ReloadClock, ReloadReason } from "./reload.js";

/** The per-wait deadline fetch the live client wraps every request with (`DSN-20`). */
export { withDeadline } from "./deadline.js";
export type { DeadlineClock, DeadlineOptions } from "./deadline.js";

/**
 * Ends the session's reads in the page: drops every kept answer in this tab,
 * tells every other tab of the origin to drop theirs at once, and tells them
 * again as this document leaves, once the server has ended the session. An
 * app's own Sign out form passes it as its `onSubmit`, as `AppHeader`'s does,
 * and still posts to `SIGN_OUT_PATH`, which revokes the session (`SEC-22`).
 */
export { endSession } from "./resources.js";

/** Keeps the user's focus where they put it across a view transition's commit (`DSN-29`). */
export { guardFocusAcrossViewTransitions } from "./focus-guard.js";
export type { GuardedDocument, GuardedElement, ViewTransitionArgument } from "./focus-guard.js";

/** Keeps a press that a view transition's start sent to the root acting on the control pressed. */
export { guardPressAcrossViewTransitions } from "./press-guard.js";
export type { PressDocument, PressedElement, PressEvent, PressWindow } from "./press-guard.js";
