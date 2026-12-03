/**
 * The golden-set runner: an app's search scored against the cases its
 * builders wrote from its seed. A case is a query as one caller sends it
 * (text, shared keys, resource types), the records a person would expect in
 * the first ten, and the records expected before every other.
 *
 * `runGoldenSet` sends each case through the `search` it is handed, which is
 * the app's real search path over its seed on a real database, and reads back
 * the records in the order returned. A record is named by one string the
 * app chooses (a card's title, or its resource type and id); the cases and
 * the adapter use the same naming.
 *
 * Measured:
 * - **recall at ten**: per case, the share of its expected records among the
 *   first ten returned; the set's figure is the mean over its cases that
 *   expect a record. Below `GOLDEN_RECALL_AT_TEN` the set fails.
 * - **exact-key-first**: on a case that names a shared key, the records
 *   named `first` come back before every other, in any order among
 *   themselves. One miss fails the set, and so does such a case naming none.
 * - **expected first**: the same on a case that names no shared key and
 *   names `first`. One miss fails the set: with one ranking leg an ordering
 *   case is all that sees recency overtake the better match.
 * - **not to be returned**: a record a case names `absent` (its caller may
 *   not see it) anywhere in what came back. One fails the set.
 *
 * A set that cannot mean anything fails too: fewer than `GOLDEN_MIN_CASES`
 * cases, no case naming a shared key, no case naming a record expected first
 * without one, a case with no text and no shared key, two cases of one name,
 * a case expecting and excluding nothing, more than ten expected records, or
 * a `first` record that is not expected. A recall threshold under
 * `GOLDEN_RECALL_FLOOR` is refused outright.
 *
 * The report counts the ordering cases with a competitor: a case naming
 * `first` whose query returned a record beyond those named. Only those can
 * fail on order; a case that returns its own records alone holds whatever
 * the ranking does.
 *
 * Cannot see: whether the cases are the ones a person would write (a set
 * written from what the ranking returns passes by construction), whether
 * `search` is the path production runs, anything about a record no case
 * names, whether the ages the seed was given are the ages production holds,
 * and how the order holds past the seed's size. Nothing holds an app to
 * having a golden set at all. It calls no provider:
 * a set with vector-leg cases is handed a `search` bound to a deterministic
 * test embedder.
 */

/** The recall at ten a golden set holds. */
export const GOLDEN_RECALL_AT_TEN = 0.9;

/** The lowest threshold a set may be run at: the recall the spec holds, less a fifth. */
export const GOLDEN_RECALL_FLOOR = 0.72;

/** The fewest cases a set holds. */
export const GOLDEN_MIN_CASES = 20;

/** How many returned records a case is read to. */
export const GOLDEN_DEPTH = 10;

export interface GoldenCaller {
  /** The seeded principal the case is sent as. */
  as: string;
  /** The scopes its token carries, where the case narrows what that principal holds. */
  scopes?: readonly string[];
}

export interface GoldenCase {
  /** What the case shows, in a few words; unique in the set. */
  name: string;
  caller: GoldenCaller;
  text?: string;
  shared_keys?: readonly { key_kind: string; value: string }[];
  resource_types?: readonly string[];
  /** The records a person would expect among the first ten. */
  expected: readonly string[];
  /** The records expected before every other, in any order among themselves. Required on a case naming a shared key. */
  first?: readonly string[];
  /** The records this caller may not see: none comes back. */
  absent?: readonly string[];
}

export interface GoldenSetInput {
  cases: readonly GoldenCase[];
  /** Sends one case through the app's search and returns the records of the first page of ten, in order. */
  search: (query: GoldenCase) => Promise<readonly string[]> | readonly string[];
  /** Default `GOLDEN_RECALL_AT_TEN`; never under `GOLDEN_RECALL_FLOOR`. */
  recallAtTen?: number;
}

export interface GoldenCaseResult {
  name: string;
  /** The query as the report prints it. */
  query: string;
  /** The first ten returned. */
  returned: string[];
  /** `null` on a case that expects no record. */
  recall: number | null;
  missing: string[];
  /** Whether the case names a shared key. */
  keyed: boolean;
  /** `null` on a case that names no `first`. */
  first_held: boolean | null;
  /** Whether the query returned a record beyond those named `first`, so the case can fail on order; `null` on a case that names none. */
  contested: boolean | null;
  /** The `absent` records that came back. */
  leaked: string[];
}

export interface GoldenSetVerdict {
  ok: boolean;
  /** The mean over the cases that expect a record; `0` where none does. */
  recall_at_ten: number;
  threshold: number;
  exact_key_first: { held: number; of: number };
  expected_first: { held: number; of: number };
  /** Of the cases naming `first`, those whose query returned a competitor. */
  contested: { cases: number; of: number };
  leaked: number;
  cases: GoldenCaseResult[];
  /** What is wrong with the set itself. */
  malformed: string[];
  report: string;
}

function queryOf(query: GoldenCase): string {
  const parts: string[] = [];
  if (typeof query.text === "string" && query.text !== "") parts.push(`text ${JSON.stringify(query.text)}`);
  for (const key of query.shared_keys ?? []) parts.push(`${key.key_kind} ${JSON.stringify(key.value)}`);
  if (query.resource_types !== undefined) parts.push(`types ${query.resource_types.join(", ")}`);
  const scopes = query.caller.scopes === undefined ? "" : ` holding ${query.caller.scopes.join(", ") || "no scope"}`;
  return `${parts.join(" + ") || "nothing"}, as ${query.caller.as}${scopes}`;
}

function malformedOf(cases: readonly GoldenCase[]): string[] {
  const out: string[] = [];
  if (cases.length < GOLDEN_MIN_CASES) {
    out.push(`the set holds ${String(cases.length)} case(s) and a golden set holds at least ${String(GOLDEN_MIN_CASES)}`);
  }
  if (!cases.some((query) => (query.shared_keys ?? []).length > 0)) {
    out.push("no case names a shared key, so exact-key-first is held on nothing");
  }
  if (!cases.some((query) => (query.shared_keys ?? []).length === 0 && (query.first ?? []).length > 0)) {
    out.push("no case without a shared key names a record expected first, so nothing sees recency or a weaker match overtake the best one");
  }
  const names = new Set<string>();
  for (const query of cases) {
    if (names.has(query.name)) out.push(`"${query.name}": two cases carry this name`);
    names.add(query.name);
    const keyed = (query.shared_keys ?? []).length > 0;
    if (!keyed && (query.text ?? "").trim() === "") out.push(`"${query.name}": it asks nothing, neither text nor a shared key`);
    if (query.expected.length === 0 && (query.absent ?? []).length === 0) {
      out.push(`"${query.name}": it expects no record and excludes none, so it measures nothing`);
    }
    if (query.expected.length > GOLDEN_DEPTH) {
      out.push(`"${query.name}": it expects ${String(query.expected.length)} records and is read to ${String(GOLDEN_DEPTH)}`);
    }
    if (keyed && query.expected.length > 0 && (query.first ?? []).length === 0) {
      out.push(`"${query.name}": it names a shared key and no record expected first, so exact-key-first is not held on it`);
    }
    for (const record of query.first ?? []) {
      if (!query.expected.includes(record)) out.push(`"${query.name}": ${record} is expected first and is not among its expected records`);
    }
    for (const record of query.absent ?? []) {
      if (query.expected.includes(record)) out.push(`"${query.name}": ${record} is both expected and not to be returned`);
    }
  }
  return out;
}

const fixed = (value: number): string => value.toFixed(3);
const mark = (ok: boolean): string => (ok ? "ok" : "FAILED");

export async function runGoldenSet(input: GoldenSetInput): Promise<GoldenSetVerdict> {
  const threshold = input.recallAtTen ?? GOLDEN_RECALL_AT_TEN;
  if (typeof threshold !== "number" || !(threshold >= GOLDEN_RECALL_FLOOR && threshold <= 1)) {
    throw new Error(
      `runGoldenSet: the recall threshold "${String(threshold)}" is not a share from ${String(GOLDEN_RECALL_FLOOR)} to 1: ` +
        `the golden set holds ${String(GOLDEN_RECALL_AT_TEN)}, which a builder moves by at most a fifth.`,
    );
  }
  const malformed = malformedOf(input.cases);
  const cases: GoldenCaseResult[] = [];
  for (const query of input.cases) {
    const all = [...(await input.search(query))];
    const returned = all.slice(0, GOLDEN_DEPTH);
    const missing = query.expected.filter((record) => !returned.includes(record));
    const first = query.first ?? [];
    const head = returned.slice(0, first.length);
    cases.push({
      name: query.name,
      query: queryOf(query),
      returned,
      recall: query.expected.length === 0 ? null : (query.expected.length - missing.length) / query.expected.length,
      missing,
      keyed: (query.shared_keys ?? []).length > 0,
      first_held: first.length === 0 ? null : first.every((record) => head.includes(record)),
      contested: first.length === 0 ? null : all.length > first.length,
      leaked: (query.absent ?? []).filter((record) => all.includes(record)),
    });
  }

  const scored = cases.filter((result) => result.recall !== null);
  const recall = scored.length === 0 ? 0 : scored.reduce((sum, result) => sum + (result.recall ?? 0), 0) / scored.length;
  const tally = (keyed: boolean): { held: number; of: number } => {
    const named = cases.filter((result) => result.keyed === keyed && result.first_held !== null);
    return { held: named.filter((result) => result.first_held === true).length, of: named.length };
  };
  const exactKeyFirst = tally(true);
  const expectedFirst = tally(false);
  const ordered = cases.filter((result) => result.contested !== null);
  const contested = { cases: ordered.filter((result) => result.contested === true).length, of: ordered.length };
  const leaked = cases.reduce((sum, result) => sum + result.leaked.length, 0);
  // The margin is floating-point noise in the mean, far below one record of one case.
  const recallHeld = recall >= threshold - 1e-9;
  const ok =
    malformed.length === 0 &&
    recallHeld &&
    exactKeyFirst.held === exactKeyFirst.of &&
    expectedFirst.held === expectedFirst.of &&
    leaked === 0;

  const lines = [
    `golden set: ${ok ? "passed" : "FAILED"} (${String(cases.length)} cases)`,
    `  recall at ten       ${fixed(recall)} over ${String(scored.length)} cases, threshold ${fixed(threshold)}: ${mark(recallHeld)}`,
    `  exact-key-first     ${String(exactKeyFirst.held)} of ${String(exactKeyFirst.of)} cases naming a shared key: ${mark(exactKeyFirst.held === exactKeyFirst.of)}`,
    `  expected first      ${String(expectedFirst.held)} of ${String(expectedFirst.of)} other cases naming a first record: ${mark(expectedFirst.held === expectedFirst.of)}`,
    `  can fail on order   ${String(contested.cases)} of ${String(contested.of)} cases naming a first record returned a competitor`,
    `  not to be returned  ${String(leaked)} returned: ${mark(leaked === 0)}`,
  ];
  for (const fault of malformed) lines.push(`  malformed: ${fault}`);
  for (const result of cases) {
    const faults: string[] = [];
    if (result.missing.length > 0) faults.push(`missing from the first ten: ${result.missing.join("; ")}`);
    if (result.first_held === false) {
      faults.push(`not first${result.keyed ? " (exact-key-first)" : ""}: ${(input.cases.find((query) => query.name === result.name)?.first ?? []).join("; ")}`);
    }
    if (result.leaked.length > 0) faults.push(`returned to a caller who may not see it: ${result.leaked.join("; ")}`);
    if (faults.length === 0) continue;
    lines.push(`  - ${result.name} [${result.query}]`);
    for (const fault of faults) lines.push(`      ${fault}`);
    lines.push(`      returned: ${result.returned.join("; ") || "nothing"}`);
  }

  return {
    ok,
    recall_at_ten: recall,
    threshold,
    exact_key_first: exactKeyFirst,
    expected_first: expectedFirst,
    contested,
    leaked,
    cases,
    malformed,
    report: lines.join("\n"),
  };
}
