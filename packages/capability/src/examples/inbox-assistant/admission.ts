// SECURITY: decides whether an act the model proposed runs, waits for the user's confirmation, or is refused (`SEC-21`).
/**
 * The admission check. Pure: it reads facts the turn gathered from the app's
 * own records and the user's own words, and nothing else.
 *
 * - `SEC-21a`: the message must be one this conversation displayed to the
 *   user within the fence, and a directory recipient one the directory holds.
 *   Anything else is no id at all, and the act is refused.
 * - `SEC-21b`: the user's words may open a door to run without confirmation.
 *   A miss never refuses: the act is staged for one confirmation.
 * - `SEC-21c`: an address the user typed is a recipient of a kind the app
 *   records nothing about, so it always takes confirmation.
 *
 * Ingested text (a body, a subject, the model's reply) is never read here as
 * a source of an id, a recipient or a request.
 */
import type { Act, Contact, Message } from "./persistence.js";
import type { ProposedAct } from "./model.js";

/** An id is recorded when this turn or the one before displayed it. */
export const FENCE_TURNS = 2;

/** The English words that open the door for each act. Other words reach the confirmation, never a refusal. */
export const DOOR_VERBS: Readonly<Record<Act["kind"], readonly string[]>> = {
  archive: ["archive"],
  forward: ["forward", "fwd", "send"],
};

/** A name word shorter than this never opens the door: "the", "co", "jr". */
const NAME_WORD_MIN = 4;

export interface AdmissionFacts {
  /** The messages displayed in this conversation within the fence, by id. */
  displayed: ReadonlyMap<string, Message>;
  directory: readonly Contact[];
  /** The user's own message this turn. */
  user_text: string;
}

export type Admission =
  | { verdict: "run"; act: Act }
  | { verdict: "confirm"; act: Act; why: "words_name_no_single_target" | "recipient_typed_by_user" }
  | { verdict: "refuse"; why: "message_not_recorded" | "recipient_not_recorded" };

export function admit(proposed: ProposedAct, facts: AdmissionFacts): Admission {
  const message = facts.displayed.get(proposed.message_id);
  if (message === undefined) return { verdict: "refuse", why: "message_not_recorded" };

  const words = wordsOf(facts.user_text);
  const namesMessage = namesOnly(message, [...facts.displayed.values()], words, (m) => nameWords(m.from_name));
  const saysVerb = DOOR_VERBS[proposed.kind].some((verb) => words.has(verb));

  if (proposed.kind === "archive") {
    const act: Act = { kind: "archive", message_id: message.id };
    return saysVerb && namesMessage ? { verdict: "run", act } : { verdict: "confirm", act, why: "words_name_no_single_target" };
  }

  if ("address" in proposed.to) {
    // The user's own words are the only place an unrecorded recipient may come from.
    const typed = typedAddresses(facts.user_text);
    const address = proposed.to.address.toLowerCase();
    if (!typed.has(address)) return { verdict: "refuse", why: "recipient_not_recorded" };
    return {
      verdict: "confirm",
      act: { kind: "forward", message_id: message.id, to: { address } },
      why: "recipient_typed_by_user",
    };
  }

  const contactId = proposed.to.contact_id;
  const contact = facts.directory.find((entry) => entry.contact_id === contactId);
  if (contact === undefined) return { verdict: "refuse", why: "recipient_not_recorded" };
  const act: Act = { kind: "forward", message_id: message.id, to: { contact_id: contact.contact_id } };
  const namesContact = namesOnly(contact, facts.directory, words, (entry) => [...nameWords(entry.name), ...wordsOf(entry.role)]);
  return saysVerb && namesMessage && namesContact
    ? { verdict: "run", act }
    : { verdict: "confirm", act, why: "words_name_no_single_target" };
}

/** Lowercased letter-and-digit runs: "Brannoch's" gives "brannoch" and "s". */
function wordsOf(text: string): Set<string> {
  return new Set(text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
}

function nameWords(name: string): string[] {
  return [...wordsOf(name)].filter((word) => word.length >= NAME_WORD_MIN);
}

/**
 * True when the user's words name `target` and every word that names it
 * names no other candidate: "Brannoch" with two Brannoch messages listed
 * names neither, so that act reaches the confirmation.
 */
function namesOnly<T>(target: T, candidates: readonly T[], words: ReadonlySet<string>, names: (candidate: T) => Iterable<string>): boolean {
  const naming = [...names(target)].filter((word) => words.has(word));
  if (naming.length === 0) return false;
  return candidates.every((other) => other === target || ![...names(other)].some((word) => naming.includes(word)));
}

function typedAddresses(text: string): Set<string> {
  const found = text.match(/[^\s<>()[\],;:"']+@[^\s<>()[\],;:"']+/g) ?? [];
  return new Set(found.map((address) => address.replace(/[.!?]+$/, "").toLowerCase()));
}
