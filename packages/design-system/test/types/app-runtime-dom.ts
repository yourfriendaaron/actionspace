/**
 * The calls an app's client makes into `./app` typecheck under the DOM lib
 * with no cast: `document`, an `HTMLElement`, a `MouseEvent` and `location`
 * are the shapes the runtime reads. `tsconfig.test-ui.json` typechecks this
 * file; nothing runs it.
 */

import { createApiClient, interceptLinks, interceptedPath, readShellRoot, type ShellRoot } from "../../src/app/index.js";

export function startApp(root: HTMLElement): ShellRoot {
  interceptLinks(document);
  document.addEventListener("click", (event: MouseEvent) => {
    void interceptedPath(event, window.location.origin);
  });
  createApiClient({ fetch, location: window.location, now: () => 0, randomUUID: () => crypto.randomUUID() });
  return readShellRoot(root);
}
