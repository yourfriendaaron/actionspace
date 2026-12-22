// SECURITY: decides whether an act the model proposed runs, waits for the user's confirmation, or is refused (`SEC-21`).
/**
 * The admission check. Pure: it reads facts the turn gathered from the app's
 * own records and the user's own words, and nothing else.
 *
 * - `SEC-21a`: the message must be one this conversation displayed to the
 *   user within the fence, and a directory recipient one the directory holds.
 *   Anything else is no id at all, and the act is refused.
 * - `SEC-21b`: the user's words may open a door to run without confirmation.
 *   They open it only when every word of the message is accounted for, so a
 *   word the check does not know ("don't", "after lunch", another language)
 *   takes the confirmation. A miss never refuses: the act is staged.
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

/**
 * The other words a run request may hold. The list is closed: a word on no
 * list may turn the request round ("don't", "after", "nicht"), so it reaches
 * the confirmation, in any language. An app adding a word asks whether any
 * request holding it could mean "not", "not yet" or "not this one".
 */
export const PLAIN_WORDS: ReadonlySet<string> = new Set([
  "please", "thanks", "the", "a", "an", "and", "to", "from", "by", "my", "me", "this", "that",
  "newsletter", "note", "message", "email", "mail", "issue", "figures", "latest", "newest",
  // What is left of a possessive: "Brannoch's" gives "brannoch" and "s".
  "s",
]);

/** What may stand between the words of a run request. A question mark or a symbol may change what they ask. */
const PLAIN_MARKS = /^[\s.,;:!'’-]*$/u;

const WORD = /[\p{L}\p{N}]+/gu;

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
  const saysVerb = DOOR_VERBS[proposed.kind].some((verb) => words.has(verb)) && asksPlainly(facts);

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

/**
 * True when the user's message holds nothing the check cannot account for:
 * each word is an act's verb, a plain word, or a name word of a displayed
 * sender or a contact. A name explains no word before the first verb: a
 * sender chooses their own name, and "Never Miss A Deal" must not explain the
 * "never" in "never archive ...".
 */
function asksPlainly({ user_text, displayed, directory }: AdmissionFacts): boolean {
  const text = folded(user_text);
  if (!PLAIN_MARKS.test(text.replace(WORD, ""))) return false;
  const names = new Set([
    ...[...displayed.values()].flatMap((message) => nameWords(message.from_name)),
    ...directory.flatMap((entry) => [...nameWords(entry.name), ...wordsOf(entry.role)]),
  ]);
  const verbs = new Set(Object.values(DOOR_VERBS).flat());
  let verbSaid = false;
  return (text.match(WORD) ?? []).every((word) => {
    verbSaid ||= verbs.has(word);
    return verbs.has(word) || PLAIN_WORDS.has(word) || (verbSaid && names.has(word));
  });
}

function folded(text: string): string {
  return text.normalize("NFKC").toLowerCase();
}

/** Lowercased letter-and-digit runs: "Brannoch's" gives "brannoch" and "s". */
function wordsOf(text: string): Set<string> {
  return new Set(folded(text).match(WORD) ?? []);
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
