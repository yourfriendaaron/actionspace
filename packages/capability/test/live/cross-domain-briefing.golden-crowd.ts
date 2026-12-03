/**
 * The crowd the golden set runs among: invented firms, people and sites
 * loaded beside the seed for the golden set alone, so a query has more than
 * ten matches and a record expected first has something to lose to. Every
 * name is invented and every domain is under `.example`.
 *
 * Four firms each have people who work there and sites they sponsor, so the
 * firm's name matches its own record once and a dozen newer records that
 * mention it. The firms differ in how much older they are than those
 * records: two months, a year, two and a half years, four years. One firm,
 * one person and one site are in a third city of their own. The rest are
 * lookalikes: names a letter or two away from a seeded or crowd name, all
 * recent, which a misspelt query also reaches.
 *
 * `age` is the days since the record last changed, a fixed table: nothing
 * here reads a clock.
 */

const ROTTERDAM = { country: "NL", city: "NLRTM", city_name: "Rotterdam" } as const;
const NAIROBI = { country: "KE", city: "KENBO", city_name: "Nairobi" } as const;
const SINGAPORE = { country: "SG", city: "SGSIN", city_name: "Singapore" } as const;

type Place = typeof ROTTERDAM | typeof NAIROBI | typeof SINGAPORE;

interface CrowdFirm {
  name: string;
  email_domain: string;
  focus: string;
  place: Place;
  age: number;
}

const firm = (name: string, email_domain: string, focus: string, place: Place, age: number): CrowdFirm => ({ name, email_domain, focus, place, age });

const FIRMS: readonly CrowdFirm[] = [
  firm("Marrowick Capital", "marrowick.example", "Backs port automation companies.", ROTTERDAM, 900),
  firm("Estergard Ventures", "estergard.example", "Backs inland barge operators.", ROTTERDAM, 1500),
  firm("Dunmarrow Holdings", "dunmarrow.example", "Holds stakes in tea estates.", NAIROBI, 400),
  firm("Quillhaven Partners", "quillhaven.example", "Backs solar irrigation makers.", NAIROBI, 60),
  firm("Halvergate Capital", "halvergate.example", "Backs shipyard robotics makers.", SINGAPORE, 220),
  // Lookalikes.
  firm("Verrowmead Capital", "verrowmead.example", "Backs dairy cooperatives.", NAIROBI, 5),
  firm("Tasselbury Ventures", "tasselbury.example", "Backs flower exporters.", NAIROBI, 9),
  firm("Ondrane Partners", "ondrane.example", "Backs coffee washing stations.", NAIROBI, 16),
  firm("Pellimoor Holdings", "pellimoor.example", "Holds stakes in grain silos.", NAIROBI, 22),
  firm("Marrowind Capital", "marrowind.example", "Backs wind farm builders.", NAIROBI, 28),
  firm("Estergarth Ventures", "estergarth.example", "Backs fish farm builders.", NAIROBI, 37),
  firm("Dunmarrock Holdings", "dunmarrock.example", "Holds stakes in quarries.", NAIROBI, 44),
  firm("Quillhaver Partners", "quillhaver.example", "Backs borehole drillers.", NAIROBI, 50),
];

/** `[full name, role, age]` for the people of one firm, in its city. */
type Member = readonly [string, string, number];

const PEOPLE_AT: Readonly<Record<string, readonly Member[]>> = {
  "Marrowick Capital": [
    ["Corvin Halloway", "Managing partner", 700],
    ["Aveline Strand", "Partner", 520],
    ["Ludovic Penhale", "Principal", 365],
    ["Maristela Quince", "Associate", 240],
    ["Tobren Ashgrove", "Analyst", 150],
    ["Ysabeau Lorne", "Investment director", 90],
    ["Caspian Wetherby", "Associate", 48],
    ["Odette Vargason", "Analyst", 25],
    ["Fenella Drummock", "Venture adviser", 11],
    ["Rurik Thackerby", "Analyst", 3],
  ],
  "Estergard Ventures": [
    ["Isaura Bellweather", "Managing director", 600],
    ["Leopold Ffoulkes", "Principal", 450],
    ["Mireille Tancred", "Associate", 330],
    ["Anselm Garrick", "Analyst", 200],
    ["Rosalind Achterberg", "Investment director", 95],
    ["Dashiell Pruett", "Associate", 45],
    ["Wilhelmina Scaife", "Analyst", 21],
    ["Emeric Vantongeren", "Venture adviser", 10],
  ],
  "Dunmarrow Holdings": [
    ["Niamh Castellane", "Managing director", 260],
    ["Barnaby Oyelaran", "Principal", 140],
    ["Seraphine Dufresne", "Associate", 70],
    ["Tiberius Okonjo", "Analyst", 33],
    ["Linnea Hartsough", "Investment director", 19],
    ["Cormac Yeardley", "Analyst", 8],
  ],
  "Quillhaven Partners": [
    ["Philippa Rennick", "Managing director", 30],
    ["Octavian Brisbois", "Principal", 20],
    ["Delphine Uzor", "Associate", 14],
    ["Matthias Kerrigane", "Analyst", 9],
    ["Annelise Tsvetkov", "Investment director", 6],
    ["Gideon Abernethie", "Analyst", 3],
    ["Soraya Whitlock", "Associate", 1],
  ],
  "Halvergate Capital": [["Ysolde Marchetti", "Principal", 35]],
  // Lookalikes.
  "Verrowmead Capital": [["Brannick Elverton", "Analyst", 4]],
  "Tasselbury Ventures": [
    ["Sunnifa Tarrant", "Associate", 13],
    ["Kestrel Wyndham", "Analyst", 27],
  ],
  "Ondrane Partners": [["Odalis Fenwright", "Associate", 41]],
  "Marrowind Capital": [["Corwin Hallowell", "Analyst", 9]],
};

/** `[site name, age]` for the sites one firm sponsors, in its city. */
type Sponsored = readonly [string, number];

const SITES_OF: Readonly<Record<string, readonly Sponsored[]>> = {
  "Marrowick Capital": [
    ["Maashaven Pier Unit", 300],
    ["Waalhaven Reach Unit", 160],
    ["Katendrecht Yard Unit", 75],
    ["Delfshaven Lock Unit", 30],
    ["Kralingen Basin Unit", 2],
  ],
  "Estergard Ventures": [
    ["Feijenoord Wharf Unit", 410],
    ["Schiedam Ferry Unit", 120],
    ["Pernis Channel Unit", 6],
  ],
  "Dunmarrow Holdings": [
    ["Karura Ridge Unit", 230],
    ["Langata Plain Unit", 110],
    ["Kilimani Gate Unit", 52],
    ["Westlands Rise Unit", 15],
    ["Gigiri Grove Unit", 4],
  ],
  "Quillhaven Partners": [
    ["Kasarani Field Unit", 26],
    ["Embakasi Cross Unit", 12],
    ["Ruaraka Bend Unit", 5],
    ["Lavington Court Unit", 2],
  ],
  "Halvergate Capital": [["Jurong Tide Unit", 80]],
  // Lookalikes.
  "Verrowmead Capital": [["Alcantar Riverbend Unit", 7]],
  "Ondrane Partners": [
    ["Saadiyah Shoal Unit", 18],
    ["Balem Quayside Unit", 29],
  ],
  "Marrowind Capital": [["Waalhavn Ridge Unit", 46]],
};

const placeOf = (name: string): Place => {
  const found = FIRMS.find((entry) => entry.name === name);
  if (found === undefined) throw new Error(`The crowd holds no firm named ${name}.`);
  return found.place;
};
const domainOf = (name: string): string => FIRMS.find((entry) => entry.name === name)?.email_domain ?? "";

/** The crowd as the app's write capabilities take it, each record with its age in days. */
export const CROWD = {
  firms: FIRMS.map(({ place, age, ...body }) => ({ age, body: { ...body, ...place } })),
  people: Object.entries(PEOPLE_AT).flatMap(([firm_name, members]) =>
    members.map(([full_name, role_title, age]) => ({
      age,
      body: {
        full_name,
        email: `${full_name.toLowerCase().replace(" ", ".")}@${domainOf(firm_name)}`,
        role_title,
        firm_name,
        ...placeOf(firm_name),
      },
    })),
  ),
  sites: Object.entries(SITES_OF).flatMap(([sponsor_name, sponsored]) =>
    sponsored.map(([name, age]) => ({ age, body: { name, sponsor_name, ...placeOf(sponsor_name) } })),
  ),
} as const;

/** Days since each crowd record last changed, by card title. */
export const CROWD_AGES: Readonly<Record<string, number>> = Object.fromEntries([
  ...CROWD.firms.map((entry) => [entry.body.name, entry.age] as const),
  ...CROWD.people.map((entry) => [entry.body.full_name, entry.age] as const),
  ...CROWD.sites.map((entry) => [entry.body.name, entry.age] as const),
]);
