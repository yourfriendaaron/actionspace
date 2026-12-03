/**
 * The wire the live layer speaks: the change read the rest surface serves and
 * the build and compatibility stamps on every response. The strings are the
 * contract with the server half, so they are stated once here.
 */

/** The change read: `GET /v1/changes?cursor=<decimal>&types=a,b`, the cursor left out on a fresh page. */
export const CHANGES_PATH = "/v1/changes";

/** The running build stamp on a response. */
export const BUILD_HEADER = "Actionspace-Build";

/** The app's compatibility level on a response. */
export const COMPAT_HEADER = "Actionspace-Compat";

/** The build stamp the bundle was made from, sent on every request. */
export const CLIENT_BUILD_HEADER = "Actionspace-Client-Build";

/** The compatibility level the bundle was made for, sent on every request. */
export const CLIENT_COMPAT_HEADER = "Actionspace-Client-Compat";

/** The stable error code of a 426 refusal: the caller is older than the server. */
export const CLIENT_OUTDATED = "client_outdated";

/** What the change read answers: the next cursor and which types changed. */
export interface ChangeSet {
  cursor: string;
  changed: string[];
}
