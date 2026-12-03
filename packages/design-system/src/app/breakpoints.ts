/**
 * Whether the viewport is narrower than Carbon's `md` (42rem) or `lg` (66rem)
 * breakpoint, for a control that changes form where CSS alone cannot change
 * it: a table toolbar's secondary action shows as an icon button with its
 * label as the tooltip on a phone, because Carbon's toolbar is one line that
 * does not wrap (`DSN-21`). Without `matchMedia` (a test's DOM) it reads as
 * wide, and on the server it reads as wide.
 */
import { useSyncExternalStore } from "react";
import { pageWindow, type PageMediaQuery } from "./page.js";

/** Below Carbon's `md` (42rem), as its `breakpoint-down(md)` mixin reads it. */
export const BELOW_MD_QUERY = "(max-width: 41.98rem)";

/** Below Carbon's `lg` (66rem), as its `breakpoint-down(lg)` mixin reads it. */
export const BELOW_LG_QUERY = "(max-width: 65.98rem)";

function query(media: string): PageMediaQuery | undefined {
  const window = pageWindow();
  return window === undefined || typeof window.matchMedia !== "function" ? undefined : window.matchMedia(media);
}

interface MediaStore {
  subscribe(onChange: () => void): () => void;
  snapshot(): boolean;
}

/** One store per query, made once, so React keeps one subscription across renders. */
const stores = new Map<string, MediaStore>();

function storeFor(media: string): MediaStore {
  let store = stores.get(media);
  if (store === undefined) {
    store = {
      subscribe: (onChange) => {
        const list = query(media);
        if (list === undefined) return () => undefined;
        list.addEventListener("change", onChange);
        return () => list.removeEventListener("change", onChange);
      },
      snapshot: () => query(media)?.matches ?? false,
    };
    stores.set(media, store);
  }
  return store;
}

function serverSnapshot(): boolean {
  return false;
}

function useBelow(media: string): boolean {
  const store = storeFor(media);
  return useSyncExternalStore(store.subscribe, store.snapshot, serverSnapshot);
}

export function useBelowMd(): boolean {
  return useBelow(BELOW_MD_QUERY);
}

export function useBelowLg(): boolean {
  return useBelow(BELOW_LG_QUERY);
}
