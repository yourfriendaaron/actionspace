/**
 * The seed: invented firms in two cities, who backs whom among them,
 * invented people across them and invented clinical sites. No firm, person, site, address or email domain
 * here is a real one; every domain is under `.example`.
 *
 * `loadSeed` sends each record through the app's own write capabilities, as
 * the seeded user who would write it, so every search entry is what a
 * capability projected in its own transaction. Nothing here writes a table.
 *
 * One firm, Verrowmere Capital, is on record in all three domains: as an
 * investor, as the employer of two people and as the sponsor of two sites.
 */
import { SCOPES } from "./scopes.js";

const ALL_READS = [SCOPES.FIRM_READ, SCOPES.PERSON_READ, SCOPES.SITE_READ, SCOPES.PACK_READ];

/** The seeded principals, each with the scopes its token carries. */
export const SEED_USERS = {
  /** Writes the records, and owns the book of contacts. */
  steward: {
    sub: "usr_steward",
    scopes: [
      ...ALL_READS,
      SCOPES.FIRM_RECORD,
      SCOPES.FIRM_ARCHIVE,
      SCOPES.BACKING_RECORD,
      SCOPES.ENQUIRY_RECORD,
      SCOPES.BOOK_OPEN,
      SCOPES.BOOK_SHARE,
      SCOPES.PERSON_RECORD,
      SCOPES.PERSON_ERASE,
      SCOPES.DRAFT_ERASE,
      SCOPES.SITE_RECORD,
      SCOPES.SITE_CLOSE,
    ],
  },
  /** Reads all three domains, and is a member of the book. */
  analyst: { sub: "usr_analyst", scopes: ALL_READS },
  /** Lacks the clinical read scope, and is a member of the book. */
  associate: { sub: "usr_associate", scopes: [SCOPES.FIRM_READ, SCOPES.PERSON_READ, SCOPES.PACK_READ] },
} as const;

export type SeedUser = keyof typeof SEED_USERS;

const LISBON = { country: "PT", city: "PTLIS", city_name: "Lisbon" } as const;
const ABU_DHABI = { country: "AE", city: "AEAUH", city_name: "Abu Dhabi" } as const;

export const SEED = {
  /** The firm on record in all three domains. */
  firm_in_three_domains: "Verrowmere Capital",
  firms: [
    { name: "Verrowmere Capital", email_domain: "verrowmere.example", ...LISBON, focus: "Backs late-stage diagnostics companies." },
    { name: "Tasselby Ventures", email_domain: "tasselby.example", ...LISBON, focus: "Backs seed-stage logistics software." },
    { name: "Ondrake Partners", email_domain: "ondrake.example", ...ABU_DHABI, focus: "Backs regional hospital operators." },
    { name: "Pellimore Holdings", email_domain: "pellimore.example", ...ABU_DHABI, focus: "Holds stakes in cold-chain carriers." },
  ],
  /** Who invests in whom among the firms: Tasselby and Ondrake share one investor, Pellimore, and nothing else does. */
  backings: [
    { firm: "Tasselby Ventures", backer: "Pellimore Holdings" },
    { firm: "Ondrake Partners", backer: "Pellimore Holdings" },
    { firm: "Tasselby Ventures", backer: "Verrowmere Capital" },
  ],
  book: { name: "Investor relations" },
  members: ["analyst", "associate"] as readonly SeedUser[],
  people: [
    { full_name: "Brannoch Elvery", email: "brannoch.elvery@verrowmere.example", role_title: "Managing partner", firm_name: "Verrowmere Capital", ...LISBON },
    { full_name: "Sunniva Tarrow", email: "sunniva.tarrow@verrowmere.example", role_title: "Principal", firm_name: "Verrowmere Capital", ...ABU_DHABI },
    { full_name: "Kester Wyndhall", email: "kester.wyndhall@tasselby.example", role_title: "Partner", firm_name: "Tasselby Ventures", ...LISBON },
    { full_name: "Odalys Fenwick", email: "odalys.fenwick@ondrake.example", role_title: "Investment director", firm_name: "Ondrake Partners", ...ABU_DHABI },
  ],
  sites: [
    { name: "Alcantara Riverside Unit", sponsor_name: "Verrowmere Capital", ...LISBON },
    { name: "Saadiyat Shore Unit", sponsor_name: "Verrowmere Capital", ...ABU_DHABI },
    { name: "Belem Quay Unit", sponsor_name: "Ondrake Partners", ...LISBON },
  ],
} as const;

/** One request to the app's REST surface, sent as a seeded user. */
export interface SeedRequest {
  as: SeedUser;
  path: string;
  body: Readonly<Record<string, unknown>>;
}

/** Sends a `POST` and returns the response body of a success; a refusal throws. */
export type SeedSender = (request: SeedRequest) => Promise<unknown>;

export interface LoadedSeed {
  book_id: string;
  /** Record ids by name. */
  firms: Record<string, string>;
  people: Record<string, string>;
  sites: Record<string, string>;
}

function idOf(response: unknown, noun: string): string {
  const record = (response as Record<string, { id?: unknown } | undefined> | null)?.[noun];
  if (typeof record?.id !== "string") throw new Error(`The seed's ${noun} came back with no id.`);
  return record.id;
}

export async function loadSeed(send: SeedSender): Promise<LoadedSeed> {
  const as = "steward" as const;
  const loaded: LoadedSeed = { book_id: "", firms: {}, people: {}, sites: {} };
  for (const firm of SEED.firms) {
    loaded.firms[firm.name] = idOf(await send({ as, path: "/v1/firms", body: firm }), "firm");
  }
  for (const backing of SEED.backings) {
    const backer_firm_id = loaded.firms[backing.backer];
    await send({ as, path: `/v1/firms/${loaded.firms[backing.firm]}/backers`, body: { backer_firm_id } });
  }
  loaded.book_id = idOf(await send({ as, path: "/v1/books", body: SEED.book }), "book");
  for (const member of SEED.members) {
    await send({ as, path: `/v1/books/${loaded.book_id}/members`, body: { user_sub: SEED_USERS[member].sub } });
  }
  for (const person of SEED.people) {
    loaded.people[person.full_name] = idOf(
      await send({ as, path: "/v1/people", body: { book_id: loaded.book_id, ...person } }),
      "person",
    );
  }
  for (const site of SEED.sites) {
    loaded.sites[site.name] = idOf(await send({ as, path: "/v1/sites", body: site }), "site");
  }
  return loaded;
}
