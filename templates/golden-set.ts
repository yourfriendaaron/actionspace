/**
 * TEMPLATE — an app's golden set: what a person searching its seed expects to
 * find. Copy to `apps/<app>/test/live/golden-set.ts` beside your copy of
 * `templates/golden-set.test.ts`, which runs it in the live tier, and replace
 * every case with ones written from your seed.
 *
 * Write a case before you run it. Its `expected` records are what a person
 * typing that query would look for, never what the ranking returned: a set
 * read off the results passes by construction and scores nothing. When a case
 * fails, tune the ranking (`createPgSearch`'s `recencyHalfLifeDays`, the
 * legs) or fix the card the record renders; do not reword the case.
 *
 * A record is named by one string of your choosing that is unique in the
 * seed and that the test's adapter can read off a card: here the card's
 * title. `caller.as` names a seeded principal; `caller.scopes` narrows the
 * scopes its token carries for that case.
 *
 * `runGoldenSet` refuses a set that cannot mean anything: fewer than twenty
 * cases, no case naming a shared key, no case without one that names a
 * record expected first, and a recall threshold under 0.72 (the 0.90 the
 * set holds, less a fifth). The four cases below are shapes, not a set.
 *
 * A seed of a dozen records cannot fail on order: nothing falls out of the
 * first ten, and a query that returns only the record it names holds
 * whatever the ranking does. Load a crowd beside the seed for this run (the
 * test's `standUp`): enough further records that several queries match more
 * than ten, a firm's name is carried by many newer records, and a misspelt
 * name reaches a lookalike. The report counts the ordering cases that
 * returned a competitor; aim for most of them.
 *
 * Cover, across every domain that declares a searchable resource type:
 * - a record's full name, one word of it, the start of it, and it misspelt;
 * - several words that sit in different parts of a card;
 * - each key kind your resource types declare, alone and beside text. A case
 *   naming a shared key names `first`: the records carrying the key, which
 *   come back before every other;
 * - a record that is the best match and older than weaker matches, with
 *   `first` naming it, at several gaps and at the longest your records live
 *   (give the records ages from a fixed table in the test, never the clock);
 * - a query with more than ten matches whose expected records must be in
 *   the first ten, and a shared key whose carriers compete with many text
 *   matches;
 * - a caller who lacks a read scope or a relationship, with `absent` naming
 *   what must not come back.
 *
 * The set fails below recall at ten of 0.90, on any `first` that is not
 * first, and on any `absent` record returned.
 */
import type { GoldenCase } from "@yourfriendaaron/conformance";

// FILL IN: your seeded principals.
const reader = { as: "reader" } as const;

// FILL IN: your cases. These four show the shapes; none is about your seed.
export const GOLDEN_SET: readonly GoldenCase[] = [
  {
    name: "a firm's full name finds it before the people who name it",
    caller: reader,
    text: "Example Holdings",
    expected: ["Example Holdings", "A Person At Example"],
    first: ["Example Holdings"],
  },
  { name: "a firm's name misspelt", caller: reader, text: "Exampel Holdings", expected: ["Example Holdings"] },
  {
    name: "a firm's email domain",
    caller: reader,
    shared_keys: [{ key_kind: "email_domain", value: "holdings.example" }],
    expected: ["Example Holdings"],
    first: ["Example Holdings"],
  },
  {
    name: "a firm's name, to a caller without the people read scope",
    caller: { as: "reader", scopes: ["app:firm.read"] },
    text: "Example Holdings",
    expected: ["Example Holdings"],
    absent: ["A Person At Example"],
  },
];
