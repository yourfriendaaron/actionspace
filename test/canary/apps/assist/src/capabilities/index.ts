/** The registry the snapshot is generated from. */
import type { Registry } from "@yourfriendaaron/capability";
import { createAssistRegistry } from "./assist/firms.js";

export const registry: Registry = createAssistRegistry();
