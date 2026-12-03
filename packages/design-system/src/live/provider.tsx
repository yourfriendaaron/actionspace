/**
 * `LiveProvider` and the hooks an app uses: the provider wraps the app,
 * supplies the wrapped fetch, and starts the change read; `useDraft` opts a
 * form into draft rescue; `useLiveNavigation` tells the layer a router other
 * than the design system's moved. `LiveProvider` is TanStack Query's consumer
 * of `createLiveClient`; an app on any other data layer builds the client
 * through the same `LiveQueryClient` slice and passes it to
 * `LiveClientProvider`, which gives the hooks the same context.
 *
 * The layer renders no DOM of its own: the provider adds only React Query's
 * context and renders its children unchanged (`DSN-15`, `DSN-17`). There is no
 * banner, toast, stamp or indicator to reuse because nothing is shown.
 */

import {
  QueryClientProvider,
  type QueryClient,
} from "@tanstack/react-query";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";

import { DesignSystemRefusal } from "../refusals.js";
import { createLiveClient, type LiveClient, type LiveFetch } from "./client.js";
import type { DraftForm, DraftStorage } from "./drafts.js";

export interface LiveProviderProps {
  /** The app's TanStack Query client; the provider also mounts its context. */
  queryClient: QueryClient;
  /** The running bundle's build stamp; absent, the page's `data-build` (`createLiveClient`'s `build`). */
  build?: string;
  /** The app's positive-integer compatibility level, a build-time constant. */
  compat: number | string;
  /** The types the app's list capabilities make watchable. */
  resourceTypes: readonly string[];
  /** The app's fetch; the page's own where none is given. */
  fetch?: LiveFetch;
  /** The cursor the page starts from; absent, its first read takes the server's horizon. */
  initialCursor?: string;
  /** Where a reload goes; `location.reload` where none is given. */
  reload?: () => void;
  /** The longest each wait of a request (the response, then each body chunk) may take, in ms; `DEFAULT_READ_TIMEOUT_MS` where none is given (`DSN-20`). */
  readTimeoutMs?: number;
  /** The tab's persistence for draft rescue; `sessionStorage` where none is given. */
  storage?: DraftStorage;
  children?: ReactNode;
}

/**
 * What `useDraft` returns: `markSaved` makes the form's current values the
 * clean baseline, and `ref` attaches the form so a late mount registers.
 */
export interface DraftHandle {
  markSaved(): void;
  ref: (form: DraftForm | null) => void;
}

/** The saved-values half of `DraftHandle`, for a caller that only names that. */
export type MarkSaved = Pick<DraftHandle, "markSaved">;

const LiveContext = createContext<LiveClient | undefined>(undefined);

function useLiveClient(): LiveClient {
  const client = useContext(LiveContext);
  if (client === undefined) {
    throw new DesignSystemRefusal(
      "useDraft, useLiveFetch, useLiveNavigation and useHoldReload read the live layer's context and must be rendered inside <LiveProvider> or <LiveClientProvider>.",
    );
  }
  return client;
}

export function LiveProvider(props: LiveProviderProps): ReactNode {
  const { queryClient, build, compat, resourceTypes, fetch, initialCursor, reload, readTimeoutMs, storage, children } =
    props;
  const [client] = useState<LiveClient>(() =>
    createLiveClient({
      queryClient,
      ...(fetch === undefined ? {} : { fetch }),
      ...(build === undefined ? {} : { build }),
      compat,
      resourceTypes,
      ...(initialCursor === undefined ? {} : { initialCursor }),
      ...(reload === undefined ? {} : { reload }),
      ...(readTimeoutMs === undefined ? {} : { readTimeoutMs }),
      ...(storage === undefined ? {} : { storage }),
    }),
  );

  return (
    <LiveClientProvider client={client}>
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    </LiveClientProvider>
  );
}

export interface LiveClientProviderProps {
  /** A client the app built with `createLiveClient`, over its own data layer's `LiveQueryClient`. */
  client: LiveClient;
  children?: ReactNode;
}

/**
 * Gives `useDraft`, `useHoldReload`, `useLiveFetch` and `useLiveNavigation` an
 * app-built live client, with no TanStack Query: it starts the client on mount
 * and stops it on unmount, and renders its children unchanged.
 */
export function LiveClientProvider(props: LiveClientProviderProps): ReactNode {
  const { client, children } = props;
  useEffect(() => {
    client.start();
    return () => client.stop();
  }, [client]);
  return <LiveContext.Provider value={client}>{children}</LiveContext.Provider>;
}

/**
 * Opts a named form into draft rescue. A dirty control is snapshotted before
 * any reload and restored into the same form afterwards; a password input or
 * a control under `[data-no-draft]` never is. Attach the returned `ref` to the
 * form: it registers on mount whichever component renders it. The `form` ref
 * object keeps registering on this hook's own commits for existing callers.
 * `markSaved` makes the current values the clean baseline, which lets a
 * waiting reload run.
 */
export function useDraft(
  formId: string,
  form?: RefObject<DraftForm | null>,
): DraftHandle {
  const client = useLiveClient();
  const held = useRef(
    new Map<DraftForm, { unregister: () => void; owners: Set<"effect" | "ref"> }>(),
  );

  const hold = useCallback(
    (element: DraftForm, owner: "effect" | "ref") => {
      const entry = held.current.get(element);
      if (entry !== undefined) {
        entry.owners.add(owner);
        return;
      }
      held.current.set(element, {
        unregister: client.drafts.register(formId, element),
        owners: new Set([owner]),
      });
    },
    [client, formId],
  );

  const release = useCallback((element: DraftForm, owner: "effect" | "ref") => {
    const entry = held.current.get(element);
    if (entry === undefined) return;
    entry.owners.delete(owner);
    if (entry.owners.size === 0) {
      entry.unregister();
      held.current.delete(element);
    }
  }, []);

  // The ref object path: no dependency list, so a form this owner mounted
  // after the hook first ran is picked up on the commit that makes it visible.
  const effectElement = useRef<DraftForm | null>(null);
  // The form the caller's ref points at now, read when called.
  const formNow = (): DraftForm | null => form?.current ?? null;
  useEffect(() => {
    const element = formNow();
    const previous = effectElement.current;
    if (element !== previous) {
      if (previous !== null) release(previous, "effect");
      effectElement.current = element;
      if (element !== null) hold(element, "effect");
    }
    return () => {
      // A cleanup also runs before an ordinary re-render; only a ref that no
      // longer points at this form means the form is gone, so the cleanup
      // reads the ref as it is then, not as it was when the effect ran.
      if (formNow() !== element && effectElement.current === element) {
        if (element !== null) release(element, "effect");
        effectElement.current = null;
      }
    };
  });

  // The callback ref path: a form a child mounts on its own state update
  // registers here on mount, whoever rendered it, and unregisters on unmount.
  const refElement = useRef<DraftForm | null>(null);
  const ref = useCallback(
    (element: DraftForm | null) => {
      const previous = refElement.current;
      if (element === previous) return;
      refElement.current = element;
      if (previous !== null) release(previous, "ref");
      if (element !== null) hold(element, "ref");
    },
    [hold, release],
  );

  // Whatever this owner still holds when it unmounts goes with it. A
  // StrictMode remount re-runs the effect above; a callback-registered form is
  // released by React detaching its ref.
  useEffect(
    () => () => {
      for (const [element, entry] of held.current) {
        if (!entry.owners.delete("effect")) continue;
        if (entry.owners.size === 0) {
          entry.unregister();
          held.current.delete(element);
        }
      }
      effectElement.current = null;
    },
    [],
  );

  return useMemo<DraftHandle>(
    () => ({ markSaved: () => client.drafts.markSaved(formId), ref }),
    [client, formId, ref],
  );
}

/** The fetch every app request goes through, carrying the bundle's stamps. */
export function useLiveFetch(): LiveFetch {
  return useLiveClient().fetch;
}

/**
 * The live client's `holdReload`: call it with a reason when the app starts
 * something a reload would break (an upload, an agent turn, a sign-in
 * redirect) and call the release it returns when that ends. A waiting build
 * reload goes at the next safe moment after the release, or a navigation.
 */
export function useHoldReload(): (reason: string) => () => void {
  const client = useLiveClient();
  return useMemo(() => (reason: string) => client.holdReload(reason), [client]);
}

/** A router other than the design system's calls this on every navigation, so a waiting reload may run; the design system's router is heard without it. */
export function useLiveNavigation(): () => void {
  const client = useLiveClient();
  return useMemo(() => () => client.notifyNavigation(), [client]);
}
