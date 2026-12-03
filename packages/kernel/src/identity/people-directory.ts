/**
 * The people directory seam: the optional lookup an adopter supplies in its
 * surfaces configuration (`configureKernelSurfaces({ peopleDirectory })`),
 * which the Authorization page's invite field queries by part of a name. The
 * kernel stays identity-provider agnostic: it defines this port and calls it
 * (`domain/people-directory.ts`), and the adopter's service integration
 * (`CONN-12`) reaches its provider.
 */

/** One person as a people directory names them. */
export interface PeopleDirectoryEntry {
  name: string;
  address: string;
}

/**
 * The adopter's people directory. `provider` is a lower-case name the
 * kernel's `connector_call_failed` log line carries (`OBS-05f`), such as
 * `microsoft-graph`. `search` answers the people matching `text` (at least
 * two characters), at most `limit` of them; it should stop when `signal`
 * aborts, which the kernel does once it stops waiting.
 */
export interface PeopleDirectory {
  provider: string;
  search(text: string, options: { limit: number; signal: AbortSignal }): Promise<readonly PeopleDirectoryEntry[]>;
}
