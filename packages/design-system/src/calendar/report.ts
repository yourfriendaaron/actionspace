/** What the calendar has already said is wrong with the events it was given. */
const reported = new Set<string>();

/**
 * Hands `message` to `reportError`, as the page reports an uncaught error, so
 * the app's own error reporting hears of a bad event: once per `key` on the
 * page, not on every render that meets it.
 */
export function reportOnce(key: string, message: string): void {
  if (reported.has(key)) return;
  reported.add(key);
  (globalThis as { reportError?: (error: unknown) => void }).reportError?.(new Error(message));
}
