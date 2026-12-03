/**
 * The fixture's people directory: a fixed list standing in for an identity
 * provider's directory, so the journeys and tests exercise the invite field's
 * suggestions without a vendor. It matches a query against any word of a
 * name, or the start of an address, ignoring case.
 */

import type { PeopleDirectory, PeopleDirectoryEntry } from "@yourfriendaaron/kernel/domain/people-directory";

/** The people the fixture's directory holds, all on `example.com`. */
export const FIXTURE_DIRECTORY_PEOPLE: readonly PeopleDirectoryEntry[] = Object.freeze([
  { name: "Nick Example", address: "nick@example.com" },
  { name: "Nina Sample", address: "nina@example.com" },
  { name: "Omar Test", address: "omar@example.com" },
]);

function matches(entry: PeopleDirectoryEntry, text: string): boolean {
  const query = text.toLowerCase();
  return entry.address.startsWith(query) || entry.name.toLowerCase().split(/\s+/u).some((word) => word.startsWith(query));
}

/** A directory over `people`, the fixture's own when absent. */
export function fixturePeopleDirectory(people: readonly PeopleDirectoryEntry[] = FIXTURE_DIRECTORY_PEOPLE): PeopleDirectory {
  return {
    provider: "fixture",
    search: (text, { limit }) => Promise.resolve(people.filter((entry) => matches(entry, text)).slice(0, limit)),
  };
}
