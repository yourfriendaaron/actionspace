/**
 * The app's boot data: `GET` answers the server wrote into the page
 * (`renderShellHtml`'s `bootData`, the `#boot-data` JSON block), so a
 * screen's first read is answered without a round trip. `mountApp` loads the
 * block; `browserApiClient` answers a `GET` from it; `useResource` refetches
 * what it answered once the page comes back from the back/forward cache.
 *
 * An answer is held for one first read only, and is fresh only while all of
 * these hold; otherwise the read goes to the network as it would without it:
 *
 * - **First load.** The document came from the server for this navigation.
 *   The page is answered `private, no-store` (`API-18a`), so a fresh
 *   navigation never takes it from the HTTP cache; a `back_forward`
 *   navigation may still be served from that cache, so its
 *   block is not loaded, and a page restored from the back/forward cache
 *   (`pageshow` with `persisted`) drops whatever it still holds.
 * - **Young.** The page was opened at most `BOOT_DATA_MAX_AGE_MS` ago, read
 *   on the page's own monotonic clock from the navigation's start, which is
 *   before the server rendered the page, so the age is never understated.
 * - **Unspent.** The first read that keeps the answer spends it; a read whose
 *   signal aborted before it was answered (a superseded or StrictMode effect)
 *   leaves it for the next. Every later read of the same URL (a `reload`, a
 *   refetch after a save) goes to the network.
 *
 * A session refresh makes no answer stale: the document load is the request
 * that refreshes a due session, so the answers were computed under the
 * session the page holds, and a refresh inside the age bound keeps the same
 * person. A session that ends (a sign-out in this tab or another, a 401) drops
 * every answer still held, so a tab that stays open asks the server.
 */

import { onSessionEnd } from "../live/resources.js";
import { pageWindow, type PageWindow } from "./page.js";

/** The id of the page's boot data block, as `renderShellHtml` writes it. */
const BOOT_DATA_ELEMENT_ID = "boot-data";

/** The longest after the page opened that its boot data may answer a read; later reads go to the network. */
export const BOOT_DATA_MAX_AGE_MS = 10_000;

/** What the store reads from the page's `performance`. */
interface PagePerformance {
  now(): number;
  getEntriesByType?(type: "navigation"): readonly { readonly type?: string }[];
}

/** What the store reads from the page's document: the block's text. */
interface BootDocument {
  getElementById(id: string): { readonly textContent: string | null } | null;
}

const held = new Map<string, object>();
/** The answers the store handed out, so `useResource` can tell what to refetch after a restore. */
let served = new WeakSet<object>();
let leaveSessionEnd: (() => void) | undefined;
let restoreListener: { window: PageWindow; listener: (event: unknown) => void } | undefined;

function pagePerformance(): PagePerformance | undefined {
  return (globalThis as unknown as { performance?: PagePerformance }).performance;
}

/** Whether `event` is a `pageshow` from the back/forward cache. */
export function isRestore(event: unknown): boolean {
  return (event as { persisted?: unknown } | null)?.persisted === true;
}

/** The block's answers, or none when it is missing, not JSON or not an object of URL to JSON object or array. */
function parseBlock(text: string | null): [string, object][] {
  if (text === null || text === "") return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return [];
  return Object.entries(parsed as Record<string, unknown>).filter((entry): entry is [string, object] => typeof entry[1] === "object" && entry[1] !== null);
}

/**
 * Loads the page's boot data block, replacing whatever the store held. A
 * `back_forward` navigation loads nothing. Called by `mountApp` before it
 * renders.
 */
export function loadBootData(document: BootDocument): void {
  held.clear();
  served = new WeakSet();
  const window = pageWindow();
  if (restoreListener !== undefined) restoreListener.window.removeEventListener("pageshow", restoreListener.listener);
  restoreListener = undefined;
  leaveSessionEnd?.();
  leaveSessionEnd = undefined;
  const navigation = pagePerformance()?.getEntriesByType?.("navigation")[0];
  if (navigation?.type === "back_forward") return;
  for (const [url, answer] of parseBlock(document.getElementById(BOOT_DATA_ELEMENT_ID)?.textContent ?? null)) held.set(url, answer);
  if (window === undefined || held.size === 0) return;
  leaveSessionEnd = onSessionEnd(() => held.clear());
  const listener = (event: unknown): void => {
    if (isRestore(event)) held.clear();
  };
  window.addEventListener("pageshow", listener);
  restoreListener = { window, listener };
}

/** The answer held for `url` while it is fresh, dropping every held answer once past the age bound; the read claims it with `spendBootData`. */
export function peekBootData(url: string): object | undefined {
  if (held.size === 0) return undefined;
  if ((pagePerformance()?.now() ?? Number.POSITIVE_INFINITY) > BOOT_DATA_MAX_AGE_MS) {
    held.clear();
    return undefined;
  }
  return held.get(url);
}

/** Claims the answer held for `url` for the read under `signal`, true when this read claimed it: every other read of it goes to the network. */
export function spendBootData(url: string, answer: object, signal: AbortSignal | undefined): boolean {
  if (held.get(url) !== answer) return false;
  held.delete(url);
  served.add(answer);
  if (signal !== undefined) served.add(signal);
  return true;
}

/**
 * Whether `value` is an answer the page's boot data gave, or the signal of a
 * read it answered: what a screen reads again after a back/forward cache
 * restore. `useResource` does it; a screen on a query cache refetches the
 * queries whose data this is true for on a `pageshow` whose `persisted` is
 * true.
 */
export function isBootData(value: unknown): boolean {
  return typeof value === "object" && value !== null && served.has(value);
}
