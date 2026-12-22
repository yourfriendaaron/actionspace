/**
 * What a held key says. A key that repeats steps many times a second, and the
 * app's announcer (`DSN-24`) says every message it is given in turn, so each
 * step said would go on being read long after the key came up. Held, only
 * where the steps ended is said, once the key comes up or the page loses
 * focus; a single press is said at once. A session that ends takes what waits
 * with it.
 */
import { useCallback, useEffect, useRef } from "react";
import { useSessionEnd } from "../live/use-session-end.js";

interface Listening {
  addEventListener(type: string, listener: (event: never) => void, capture?: boolean): void;
  removeEventListener(type: string, listener: (event: never) => void, capture?: boolean): void;
}

const page = globalThis as unknown as Partial<Listening> & { document?: Listening };

/** `announce` for the place each step of a key reaches. */
export function useHeldKeyAnnounce(announce: (text: string) => void): (text: string) => void {
  const repeating = useRef(false);
  const waiting = useRef<string | null>(null);
  useSessionEnd(() => {
    waiting.current = null;
  });

  useEffect(() => {
    const pressed = (event: { readonly repeat?: boolean }): void => {
      repeating.current = event.repeat === true;
    };
    const released = (): void => {
      repeating.current = false;
      if (waiting.current === null) return;
      const last = waiting.current;
      waiting.current = null;
      announce(last);
    };
    // Captured, so the press is known before any handler steps for it.
    page.document?.addEventListener("keydown", pressed, true);
    page.document?.addEventListener("keyup", released, true);
    page.addEventListener?.("blur", released);
    return () => {
      page.document?.removeEventListener("keydown", pressed, true);
      page.document?.removeEventListener("keyup", released, true);
      page.removeEventListener?.("blur", released);
    };
  }, [announce]);

  return useCallback(
    (text) => {
      if (repeating.current) {
        waiting.current = text;
        return;
      }
      // Said after what a held key left, never before it.
      waiting.current = null;
      announce(text);
    },
    [announce],
  );
}
