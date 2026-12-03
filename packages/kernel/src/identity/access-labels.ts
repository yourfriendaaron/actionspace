/**
 * The words and the path the kernel's access notifications share with its
 * pages (`DSN-07`): the kernel's own roles and app as people read them, and
 * the prefix of the page the welcome links to, which signs a person in and
 * opens the app.
 */

import { KERNEL_ADMIN_ROLE, KERNEL_AGENT_SPONSOR_ROLE } from "./scopes.js";

/** The kernel's own roles as people read them; the admin pages use the same words. */
export const KERNEL_ROLE_LABELS: Readonly<Record<string, string>> = Object.freeze({
  [KERNEL_ADMIN_ROLE]: "kernel administrator",
  [KERNEL_AGENT_SPONSOR_ROLE]: "agent sponsor",
});

/** The kernel app as people read it. */
export const KERNEL_APP_LABEL = "Kernel";

/** The page the welcome links to: it signs the person in and opens the app. */
export const APP_OPEN_PATH_PREFIX = "/apps";
