/**
 * Typed text that a frame holds without rendering on every keystroke
 * (`DSN-19`). The frame creates the store once and hands it down; only the
 * field reads it with `useFieldValue`, so a keystroke renders that field's
 * subtree and nothing above it. The frame reads the text when it needs it,
 * on submit, with `store.get()`, which subscribes to nothing.
 *
 * A store, not a context: a context value that changes per keystroke renders
 * every consumer, and one built in render renders them on every render.
 */

import { useSyncExternalStore } from "react";

export interface FieldStore<T> {
  /** The current value; reading it subscribes to nothing. */
  get(): T;
  /** Sets the value and renders the fields that read it; the same value renders nothing. */
  set(next: T): void;
  /** Called after every change; returns the unsubscribe. */
  subscribe(listener: () => void): () => void;
}

export function createFieldStore<T>(initial: T): FieldStore<T> {
  let value = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    set(next) {
      if (Object.is(next, value)) return;
      value = next;
      for (const listener of [...listeners]) listener();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/** The store's value, rendering only the component that calls it when it changes. */
export function useFieldValue<T>(store: FieldStore<T>): T {
  return useSyncExternalStore(store.subscribe, store.get, store.get);
}
