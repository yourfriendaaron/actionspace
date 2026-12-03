/**
 * The cross-domain-briefing example's golden set: what a person searching
 * the seed would expect to find, written from `seed.ts` and never from what
 * the ranking returns. A record is named by its card's title, which is unique
 * in the seed. `cross-domain-briefing.test.ts` runs it over REST on the real
 * database and holds it to the golden-set thresholds
 * (`packages/conformance/src/golden-set.ts`).
 *
 * The set runs among the crowd of `cross-domain-briefing.golden-crowd.ts`,
 * loaded beside the seed for this run alone, so a firm's name has more than
 * ten matches and a misspelt name reaches a lookalike. A case names the
 * records a person means, never the lookalikes.
 *
 * The seed and the crowd are loaded in one moment, so `GOLDEN_AGES` gives
 * each record the age it would have in an app that has run for some years: a
 * firm recorded long before the people and sites that name it. Without it no
 * case sees recency overtake a better match.
 *
 * `GOLDEN_SET` runs twice: with no embedder bound, and with the test embedder
 * bound and every entry the fill may read embedded. `GOLDEN_VECTOR_SET` runs
 * beside it in the second mode alone: queries a person would write that
 * share no word with the record they mean, which only the vector leg can
 * answer. `GOLDEN_TOPICS` is all the test embedder knows of meaning: the
 * words these queries use, each beside the words of the cards it stands for.
 *
 * `GOLDEN_PREFIX_SET` is sent as typing-ahead in both modes: what a person
 * has typed part of the way to a record, the last word unfinished.
 */
import type { GoldenCase } from "../../../conformance/src/golden-set.js";
import { SCOPES } from "../../src/examples/cross-domain-briefing/scopes.js";
import { CROWD_AGES } from "./cross-domain-briefing.golden-crowd.js";

/** Days since each record last changed, by card title: the seed's, then the crowd's. */
export const GOLDEN_AGES: Readonly<Record<string, number>> = {
  ...CROWD_AGES,
  "Verrowmere Capital": 540,
  "Tasselby Ventures": 30,
  "Ondrake Partners": 365,
  "Pellimore Holdings": 200,
  "Brannoch Elvery": 120,
  "Sunniva Tarrow": 14,
  "Kester Wyndhall": 400,
  "Odalys Fenwick": 60,
  "Alcantara Riverside Unit": 7,
  "Saadiyat Shore Unit": 90,
  "Belem Quay Unit": 250,
};

const analyst = { as: "analyst" } as const;
/** A member of the book who lacks the clinical read scope. */
const associate = { as: "associate" } as const;

const VERROWMERE = ["Verrowmere Capital", "Brannoch Elvery", "Sunniva Tarrow", "Alcantara Riverside Unit", "Saadiyat Shore Unit"];
const IN_ABU_DHABI = ["Ondrake Partners", "Pellimore Holdings", "Sunniva Tarrow", "Odalys Fenwick", "Saadiyat Shore Unit"];
const IN_LISBON = ["Verrowmere Capital", "Tasselby Ventures", "Brannoch Elvery", "Kester Wyndhall", "Alcantara Riverside Unit", "Belem Quay Unit"];
const SITES = ["Alcantara Riverside Unit", "Saadiyat Shore Unit", "Belem Quay Unit"];
const MARROWICK_SITES = ["Maashaven Pier Unit", "Waalhaven Reach Unit", "Katendrecht Yard Unit", "Delfshaven Lock Unit", "Kralingen Basin Unit"];
const IN_SINGAPORE = ["Halvergate Capital", "Ysolde Marchetti", "Jurong Tide Unit"];

export const GOLDEN_SET: readonly GoldenCase[] = [
  // Firm names.
  {
    name: "a firm's full name finds it first, older than the people and sites that name it",
    caller: analyst,
    text: "Verrowmere Capital",
    expected: VERROWMERE,
    first: ["Verrowmere Capital"],
  },
  { name: "one word of a firm's name", caller: analyst, text: "Tasselby", expected: ["Tasselby Ventures", "Kester Wyndhall"], first: ["Tasselby Ventures"] },
  {
    name: "a firm's name finds it before the newer person and site that name it",
    caller: analyst,
    text: "Ondrake",
    expected: ["Ondrake Partners", "Odalys Fenwick", "Belem Quay Unit"],
    first: ["Ondrake Partners"],
  },
  { name: "the start of a firm's name", caller: analyst, text: "Verrow", expected: ["Verrowmere Capital"] },
  { name: "a firm's name misspelt in both words", caller: analyst, text: "Verowmere Capitol", expected: ["Verrowmere Capital"], first: ["Verrowmere Capital"] },
  { name: "a firm's name with a letter dropped", caller: analyst, text: "Pelimore", expected: ["Pellimore Holdings"] },

  // Person names.
  { name: "a person's full name", caller: analyst, text: "Brannoch Elvery", expected: ["Brannoch Elvery"], first: ["Brannoch Elvery"] },
  { name: "a person's surname", caller: analyst, text: "Fenwick", expected: ["Odalys Fenwick"] },
  { name: "the start of a person's first name", caller: analyst, text: "Sunni", expected: ["Sunniva Tarrow"] },
  { name: "a person's surname misspelt", caller: analyst, text: "Kester Windhall", expected: ["Kester Wyndhall"], first: ["Kester Wyndhall"] },

  // Site names.
  { name: "two words of a site's name", caller: analyst, text: "Saadiyat Shore", expected: ["Saadiyat Shore Unit"], first: ["Saadiyat Shore Unit"] },
  { name: "a site's name misspelt", caller: analyst, text: "Alcantra Riverside", expected: ["Alcantara Riverside Unit"] },

  // Several words, across what a card says.
  {
    name: "a firm and a city",
    caller: analyst,
    text: "Verrowmere Lisbon",
    expected: ["Verrowmere Capital", "Brannoch Elvery", "Alcantara Riverside Unit"],
  },
  { name: "a role and a firm", caller: analyst, text: "partner Tasselby", expected: ["Kester Wyndhall"], first: ["Kester Wyndhall"] },
  { name: "a city by name", caller: analyst, text: "Abu Dhabi", expected: IN_ABU_DHABI },
  { name: "a kind of record and a city", caller: analyst, text: "clinical site Lisbon", expected: ["Alcantara Riverside Unit", "Belem Quay Unit"] },
  { name: "what a firm backs, in one word", caller: analyst, text: "diagnostics", expected: ["Verrowmere Capital"] },
  { name: "what a firm backs, in two words", caller: analyst, text: "logistics software", expected: ["Tasselby Ventures"] },
  { name: "what a firm holds, hyphenated", caller: analyst, text: "cold-chain carriers", expected: ["Pellimore Holdings"] },
  { name: "what a firm backs, in the singular", caller: analyst, text: "hospital operator", expected: ["Ondrake Partners"] },
  { name: "a city, within one resource type", caller: analyst, text: "Lisbon", resource_types: ["investors.firm"], expected: ["Verrowmere Capital", "Tasselby Ventures"] },

  // Shared keys.
  {
    name: "a person's email address, as typed",
    caller: analyst,
    shared_keys: [{ key_kind: "email", value: "Brannoch.Elvery@Verrowmere.Example" }],
    expected: ["Brannoch Elvery"],
    first: ["Brannoch Elvery"],
  },
  {
    name: "a firm's email domain",
    caller: analyst,
    shared_keys: [{ key_kind: "email_domain", value: "ondrake.example" }],
    expected: ["Ondrake Partners"],
    first: ["Ondrake Partners"],
  },
  {
    name: "a sender's address and the firm's name: the firm, then who is known there",
    caller: analyst,
    text: "Tasselby",
    shared_keys: [{ key_kind: "email_domain", value: "someone@tasselby.example" }],
    expected: ["Tasselby Ventures", "Kester Wyndhall"],
    first: ["Tasselby Ventures"],
  },
  {
    name: "an email domain beside text that names another firm",
    caller: analyst,
    text: "Tasselby Ventures",
    shared_keys: [{ key_kind: "email_domain", value: "verrowmere.example" }],
    expected: ["Verrowmere Capital", "Tasselby Ventures"],
    first: ["Verrowmere Capital"],
  },
  {
    name: "a city code finds every record there, in all three domains",
    caller: analyst,
    shared_keys: [{ key_kind: "city", value: "ae auh" }],
    expected: IN_ABU_DHABI,
    first: IN_ABU_DHABI,
  },
  {
    name: "a country code",
    caller: analyst,
    shared_keys: [{ key_kind: "country", value: "pt" }],
    expected: IN_LISBON,
    first: IN_LISBON,
  },
  {
    name: "a firm's name within a city: what matches both comes first",
    caller: analyst,
    text: "Verrowmere",
    shared_keys: [{ key_kind: "city", value: "PTLIS" }],
    expected: ["Verrowmere Capital", "Brannoch Elvery", "Alcantara Riverside Unit"],
    first: ["Verrowmere Capital", "Brannoch Elvery", "Alcantara Riverside Unit"],
  },

  // Callers who may not see everything.
  {
    name: "a firm's name, to a caller without the clinical read scope",
    caller: associate,
    text: "Verrowmere Capital",
    expected: ["Verrowmere Capital", "Brannoch Elvery", "Sunniva Tarrow"],
    first: ["Verrowmere Capital"],
    absent: SITES,
  },
  {
    name: "a city code, to a caller without the clinical read scope",
    caller: associate,
    shared_keys: [{ key_kind: "city", value: "AEAUH" }],
    expected: ["Ondrake Partners", "Pellimore Holdings", "Sunniva Tarrow", "Odalys Fenwick"],
    first: ["Ondrake Partners", "Pellimore Holdings", "Sunniva Tarrow", "Odalys Fenwick"],
    absent: SITES,
  },
  { name: "a site's name, to a caller without the clinical read scope", caller: associate, text: "Belem Quay", expected: [], absent: SITES },
  {
    name: "a firm's name, to a caller holding the firm read scope alone",
    caller: { as: "analyst", scopes: [SCOPES.FIRM_READ] },
    text: "Verrowmere",
    expected: ["Verrowmere Capital"],
    absent: ["Brannoch Elvery", "Sunniva Tarrow", ...SITES],
  },
  {
    name: "a city, to a caller holding the clinical read scope alone",
    caller: { as: "analyst", scopes: [SCOPES.SITE_READ] },
    text: "Lisbon",
    expected: ["Alcantara Riverside Unit", "Belem Quay Unit"],
    absent: ["Verrowmere Capital", "Tasselby Ventures", "Brannoch Elvery", "Kester Wyndhall"],
  },

  // Among the crowd: a firm's own record against a dozen newer records that name it.
  {
    name: "a firm's full name, the firm two months older than the newest record naming it",
    caller: analyst,
    text: "Quillhaven Partners",
    expected: ["Quillhaven Partners"],
    first: ["Quillhaven Partners"],
  },
  {
    name: "a firm's full name, the firm a year older than the newest record naming it",
    caller: analyst,
    text: "Dunmarrow Holdings",
    expected: ["Dunmarrow Holdings"],
    first: ["Dunmarrow Holdings"],
  },
  {
    name: "a firm's full name, the firm two and a half years older than the newest record naming it",
    caller: analyst,
    text: "Marrowick Capital",
    expected: ["Marrowick Capital"],
    first: ["Marrowick Capital"],
  },
  {
    name: "a firm's full name, the firm four years older than the newest record naming it",
    caller: analyst,
    text: "Estergard Ventures",
    expected: ["Estergard Ventures"],
    first: ["Estergard Ventures"],
  },
  { name: "one word of a firm's name, among sixteen records that carry it", caller: analyst, text: "Marrowick", expected: ["Marrowick Capital"], first: ["Marrowick Capital"] },
  { name: "one word of a firm's name, beside a newer lookalike", caller: analyst, text: "Quillhaven", expected: ["Quillhaven Partners"], first: ["Quillhaven Partners"] },
  { name: "a firm and its city, among more than ten records", caller: analyst, text: "Marrowick Rotterdam", expected: ["Marrowick Capital"], first: ["Marrowick Capital"] },
  {
    name: "a firm's name misspelt, beside a lookalike two and a half years newer",
    caller: analyst,
    text: "Marowick Capital",
    expected: ["Marrowick Capital"],
    first: ["Marrowick Capital"],
  },
  {
    name: "a person's full name, beside a lookalike two years newer",
    caller: analyst,
    text: "Corvin Halloway",
    expected: ["Corvin Halloway"],
    first: ["Corvin Halloway"],
  },
  { name: "a role and a firm, among sixteen records that name the firm", caller: analyst, text: "partner Marrowick", expected: ["Corvin Halloway", "Aveline Strand"] },

  // Shared keys against many text matches.
  {
    name: "a sender's address and the firm's name: the person, then the firm, before sixteen text matches",
    caller: analyst,
    text: "Marrowick Capital",
    shared_keys: [{ key_kind: "email", value: "Ludovic.Penhale@marrowick.example" }],
    expected: ["Ludovic Penhale", "Marrowick Capital"],
    first: ["Ludovic Penhale"],
  },
  {
    name: "a firm's email domain beside a city that thirty records name",
    caller: analyst,
    text: "Rotterdam",
    shared_keys: [{ key_kind: "email_domain", value: "marrowick.example" }],
    expected: ["Marrowick Capital"],
    first: ["Marrowick Capital"],
  },
  {
    name: "a city code beside the name of a firm elsewhere: who is there, then the firm",
    caller: analyst,
    text: "Marrowick Capital",
    shared_keys: [{ key_kind: "city", value: "SG SIN" }],
    expected: [...IN_SINGAPORE, "Marrowick Capital"],
    first: IN_SINGAPORE,
  },
  {
    name: "a firm's email domain and one word of its name, the firm four years older than the rest",
    caller: analyst,
    text: "Estergard",
    shared_keys: [{ key_kind: "email_domain", value: "estergard.example" }],
    expected: ["Estergard Ventures"],
    first: ["Estergard Ventures"],
  },

  // Callers who may not see everything, among the crowd.
  {
    name: "a crowded firm's name, to a caller without the clinical read scope",
    caller: associate,
    text: "Marrowick Capital",
    expected: ["Marrowick Capital"],
    first: ["Marrowick Capital"],
    absent: MARROWICK_SITES,
  },
  {
    name: "a city thirty records name, to a caller holding the firm read scope alone",
    caller: { as: "analyst", scopes: [SCOPES.FIRM_READ] },
    text: "Rotterdam",
    expected: ["Marrowick Capital", "Estergard Ventures"],
    absent: ["Corvin Halloway", "Isaura Bellweather", "Maashaven Pier Unit", "Feijenoord Wharf Unit"],
  },
];

/**
 * What the test embedder is told: each topic, and the words that mean it in
 * a card or in a query. A plural stands beside its singular because the
 * embedder knows no inflection.
 */
export const GOLDEN_TOPICS: Readonly<Record<string, readonly string[]>> = {
  funding: ["backs", "funds", "finances", "investor", "holds", "stakes"],
  company: ["companies", "startups", "businesses"],
  diagnostics: ["diagnostics", "testing", "screening"],
  logistics: ["logistics", "freight", "carriers", "haulage"],
  cold: ["cold", "chain", "refrigerated", "chilled"],
  hospital: ["hospital", "hospitals", "clinics"],
  operator: ["operator", "operators"],
  automation: ["automation", "robotics", "robots"],
  leader: ["managing", "leads", "chief", "executive"],
  aquaculture: ["fish", "aquaculture", "seafood"],
  renewable: ["wind", "solar", "renewable", "turbines"],
  barge: ["barge", "barges", "boats", "river"],
};

/** A caller holding the firm read scope alone. */
const firmsOnly = { as: "analyst", scopes: [SCOPES.FIRM_READ] } as const;
const WHO_LEADS = ["Brannoch Elvery", "Corvin Halloway", "Isaura Bellweather", "Niamh Castellane", "Philippa Rennick"];

export const GOLDEN_VECTOR_SET: readonly GoldenCase[] = [
  // Paraphrases: no word of the query is in the record it means.
  {
    name: "what a firm backs, in other words",
    caller: analyst,
    text: "funds medical testing startups",
    expected: ["Verrowmere Capital"],
    first: ["Verrowmere Capital"],
  },
  { name: "what a firm holds, in other words", caller: analyst, text: "refrigerated freight", expected: ["Pellimore Holdings"], first: ["Pellimore Holdings"] },
  { name: "what a crowd firm backs, in other words", caller: analyst, text: "river boats", expected: ["Estergard Ventures"], first: ["Estergard Ventures"] },
  { name: "a trade in one word no card uses", caller: analyst, text: "aquaculture", expected: ["Estergarth Ventures"], first: ["Estergarth Ventures"] },
  { name: "a field two firms back, in words neither card uses", caller: analyst, text: "renewable energy", expected: ["Marrowind Capital", "Quillhaven Partners"] },
  { name: "a person by what they do at a firm, in other words", caller: analyst, text: "who leads Verrowmere", expected: ["Brannoch Elvery"] },

  // A paraphrase beside a keyword match for another record: the record that says the word comes first.
  {
    name: "a word one firm's card uses and another's means",
    caller: analyst,
    text: "robotics",
    expected: ["Halvergate Capital", "Marrowick Capital"],
    first: ["Halvergate Capital"],
  },

  // Both legs answer.
  { name: "what a firm backs, in the card's own words", caller: analyst, text: "hospital operators", expected: ["Ondrake Partners"], first: ["Ondrake Partners"] },

  // Callers who may not see everything: the vector leg returns no entry the keyword leg would not.
  { name: "who leads a firm, to a caller holding the firm read scope alone", caller: firmsOnly, text: "chief executive", expected: [], absent: WHO_LEADS },
  {
    name: "what a firm backs, in other words, to a caller holding the clinical read scope alone",
    caller: { as: "analyst", scopes: [SCOPES.SITE_READ] },
    text: "funds medical testing startups",
    expected: [],
    absent: ["Verrowmere Capital", "Marrowick Capital", "Brannoch Elvery"],
  },
];

export const GOLDEN_PREFIX_SET: readonly GoldenCase[] = [
  // A name, part typed.
  { name: "a firm's name, half typed", caller: analyst, text: "Verrowm", expected: ["Verrowmere Capital"] },
  {
    name: "a firm's first word and the start of its second",
    caller: analyst,
    text: "Verrowmere Cap",
    expected: ["Verrowmere Capital"],
    first: ["Verrowmere Capital"],
  },
  { name: "a firm's name, half typed, among sixteen records that carry it", caller: analyst, text: "Marrowi", expected: ["Marrowick Capital"] },
  { name: "the start of a person's first name, as typed", caller: analyst, text: "Sunni", expected: ["Sunniva Tarrow"] },
  { name: "a person's first name and the start of the surname", caller: analyst, text: "Kester Wyn", expected: ["Kester Wyndhall"], first: ["Kester Wyndhall"] },
  { name: "the first two letters of a person's name", caller: analyst, text: "Od", expected: ["Odalys Fenwick"] },
  { name: "the start of a site's name", caller: analyst, text: "Saadiy", expected: ["Saadiyat Shore Unit"] },

  // Words of a card, part typed.
  { name: "what a firm backs, half typed", caller: analyst, text: "diagn", expected: ["Verrowmere Capital"], first: ["Verrowmere Capital"] },
  { name: "what a firm holds, hyphenated and half typed", caller: analyst, text: "cold-ch", expected: ["Pellimore Holdings"] },
  { name: "a role and the start of a firm's name", caller: analyst, text: "partner Tassel", expected: ["Kester Wyndhall"], first: ["Kester Wyndhall"] },
  { name: "the start of a firm's name, within one resource type", caller: analyst, text: "Tassel", resource_types: ["investors.firm"], expected: ["Tasselby Ventures"] },

  // Callers who may not see everything: a prefix returns nothing the whole word would not.
  { name: "the start of a site's name, to a caller without the clinical read scope", caller: associate, text: "Saadiy", expected: [], absent: SITES },
  { name: "the start of a person's name, to a caller holding the firm read scope alone", caller: firmsOnly, text: "Sunni", expected: [], absent: ["Sunniva Tarrow"] },
  {
    name: "a firm's name, half typed, to a caller holding the firm read scope alone",
    caller: firmsOnly,
    text: "Verrowm",
    expected: ["Verrowmere Capital"],
    absent: ["Brannoch Elvery", "Sunniva Tarrow", ...SITES],
  },
];
