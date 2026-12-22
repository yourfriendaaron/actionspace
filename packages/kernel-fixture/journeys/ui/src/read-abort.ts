/**
 * Whether a failed poll read counts as one the app did not answer. A read the
 * poll aborted because the page hid, the poll stopped or a newer read
 * superseded it changes nothing on screen; one aborted by the poll's own
 * deadline (a `TimeoutError`) is a read nobody answered.
 */
export function showsReadFailure(signal: AbortSignal): boolean {
  if (!signal.aborted) return true;
  const reason: unknown = signal.reason;
  return typeof reason === "object" && reason !== null && (reason as { name?: unknown }).name === "TimeoutError";
}
