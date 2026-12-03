/**
 * The registry the snapshot is generated from. The server binds the change
 * read to runtime-pg's change marks; the snapshot reads only declarations.
 */
import type { Registry } from "@yourfriendaaron/capability";
import { createDeskRegistry } from "./desk/notes.js";

export const registry: Registry = createDeskRegistry({
  read: async () => {
    throw new Error("the snapshot's registry reads no change marks");
  },
});
