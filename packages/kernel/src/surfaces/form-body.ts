/**
 * The kernel's form POSTs' body cap: every form the kernel takes (an admin
 * page's, the OAuth token, revoke, device and authorize endpoints', a step-up
 * decision's) is a few short fields, so a hand-mounted form POST carrying
 * more than `FORM_MAX_BYTES` is refused `413` and never buffered past the
 * cap, before the body is parsed, authenticated or run against a capability.
 * The REST surface caps its bodies the same way (`@yourfriendaaron/capability`
 * `surfaces/rest.ts`, `DEFAULT_MAX_BODY_BYTES`).
 *
 * A stated `Content-Length` over the cap is refused unread; a body without
 * one is read only up to the cap.
 */

import { bodyLimit } from "hono/body-limit";
import type { MiddlewareHandler } from "hono";

/** The most bytes a kernel form POST may carry: ample for every form it takes, a signed client assertion included. */
export const FORM_MAX_BYTES = 16 * 1024;

/** Mounted before each hand-mounted form POST's handler. */
export const formBodyLimit: MiddlewareHandler = bodyLimit({
  maxSize: FORM_MAX_BYTES,
  onError: (c) => c.text("The form is larger than the kernel takes.", 413),
});
