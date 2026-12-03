/**
 * The call the pointer-focus upgrade step documents typechecks under the DOM
 * lib with no cast: a DOM `Document` is a `GuardedDocument`.
 * `tsconfig.test-ui.json` typechecks this file; nothing runs it.
 */

import { guardFocusAcrossViewTransitions } from "../../src/live/focus-guard.js";

export function startApp(): void {
  guardFocusAcrossViewTransitions(document);
}
