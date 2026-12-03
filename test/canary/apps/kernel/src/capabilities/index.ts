/** The registry the snapshot is generated from. */
import type { Registry } from "@yourfriendaaron/capability";
import { createKernelAppRegistry } from "./kernel/registry.js";

export const registry: Registry = createKernelAppRegistry();
