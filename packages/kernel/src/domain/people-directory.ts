/**
 * The people directory: an optional lookup the adopter supplies in its
 * surfaces configuration (`configureKernelSurfaces({ peopleDirectory })`),
 * which the Authorization page's invite form queries by part of a name. The
 * kernel stays identity-provider agnostic: it defines this seam and calls it,
 * and the adopter's service integration (`CONN-12`) reaches its provider.
 *
 * - What a directory answers is external text. Only each entry's name and
 *   address are kept: a name loses control and format characters and is cut
 *   to `PERSON_NAME_MAX`; an address is lower-cased, must be an address, and
 *   must be on the tenant's invite domain when one is set, since no other
 *   address can be invited. At most `limit` entries, one per address.
 * - A directory that throws or does not answer within `DIRECTORY_TIMEOUT_MS`
 *   is a degraded answer, never a failure: the invite form stays a plain
 *   address field. The caller logs it, and never the query text.
 */

import { NotFound } from "@yourfriendaaron/capability";
import type { PeopleDirectory, PeopleDirectoryEntry } from "../identity/people-directory.js";

export type { PeopleDirectory, PeopleDirectoryEntry } from "../identity/people-directory.js";

/** The most people one search returns. */
export const DIRECTORY_SEARCH_LIMIT = 10;
/** How long a search waits for the directory before it answers degraded. */
export const DIRECTORY_TIMEOUT_MS = 3000;
/** The longest name kept, from a directory or an invite form. */
export const PERSON_NAME_MAX = 200;

const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// Control and format characters: line breaks, bidirectional overrides, zero-width marks.
const UNPRINTABLE = /[\p{Cc}\p{Cf}]/gu;

/** A person's name as the kernel keeps it, or `undefined` when nothing printable is left. */
export function personName(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  // Cut by code point, so a name never ends in half a surrogate pair.
  const name = [...raw.replace(UNPRINTABLE, " ").replace(/\s+/g, " ").trim()].slice(0, PERSON_NAME_MAX).join("").trim();
  return name === "" ? undefined : name;
}

/** The entries a directory answered, as the kernel returns them. */
export function directoryEntries(raw: unknown, input: { domain: string | undefined; limit: number }): PeopleDirectoryEntry[] {
  if (!Array.isArray(raw)) return [];
  const suffix = input.domain === undefined ? undefined : `@${input.domain.toLowerCase()}`;
  const seen = new Set<string>();
  const entries: PeopleDirectoryEntry[] = [];
  for (const candidate of raw as unknown[]) {
    if (entries.length >= input.limit) break;
    if (typeof candidate !== "object" || candidate === null) continue;
    const { name: rawName, address: rawAddress } = candidate as Record<string, unknown>;
    if (typeof rawAddress !== "string") continue;
    const address = rawAddress.trim().toLowerCase();
    if (address.length > 254 || !EMAIL_SHAPE.test(address)) continue;
    if (suffix !== undefined && !address.endsWith(suffix)) continue;
    const name = personName(rawName);
    if (name === undefined || seen.has(address)) continue;
    seen.add(address);
    entries.push({ name, address });
  }
  return entries;
}

/** A search's answer: the matches, or `degraded` with none when the directory failed. */
export type DirectorySearchResult =
  | { people: PeopleDirectoryEntry[]; degraded: false }
  | { people: []; degraded: true; reason: "threw" | "timed_out" };

/**
 * Searches the directory, waiting at most `timeoutMs`. No directory is a
 * `404`: the route is not there for a kernel without one.
 */
export async function searchPeopleDirectory(
  directory: PeopleDirectory | undefined,
  input: { text: string; domain: string | undefined; limit?: number; timeoutMs?: number },
): Promise<DirectorySearchResult> {
  if (directory === undefined) throw new NotFound("kernel.people_directory");
  const limit = input.limit ?? DIRECTORY_SEARCH_LIMIT;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<"timed_out">((resolve) => {
    timer = setTimeout(() => resolve("timed_out"), input.timeoutMs ?? DIRECTORY_TIMEOUT_MS);
  });
  try {
    const answered = await Promise.race([directory.search(input.text, { limit, signal: controller.signal }), timedOut]);
    if (answered === "timed_out") {
      controller.abort();
      return { people: [], degraded: true, reason: "timed_out" };
    }
    return { people: directoryEntries(answered, { domain: input.domain, limit }), degraded: false };
  } catch {
    controller.abort();
    return { people: [], degraded: true, reason: "threw" };
  } finally {
    clearTimeout(timer);
  }
}
