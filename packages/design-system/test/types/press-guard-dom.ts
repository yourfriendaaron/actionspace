/**
 * The startup call the press-guard upgrade step documents typechecks under the
 * DOM lib with no cast: a DOM `Document` is a `PressDocument` and `window` a
 * `PressWindow`. `tsconfig.test-ui.json` typechecks this file; nothing runs it.
 */

import { guardPressAcrossViewTransitions } from "../../src/live/press-guard.js";

export function startApp(): void {
  guardPressAcrossViewTransitions(document, window);
}
