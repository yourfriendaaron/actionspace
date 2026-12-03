/**
 * The example's seed (`DATA-17`): synthetic invoices, each with a region, a
 * state, a due date and the people who work on it, so two askers see
 * different invoices; the files attached to them; and the people who sign
 * in, with the scopes each holds. Every due date is in the past, so
 * "overdue" does not depend on the day a test runs. The rows that sit on a
 * boundary say so in their comments: a day that differs between UTC and
 * Asia/Dubai, a revoked member, a file the count leaves out.
 *
 * `DISJOINT_INVOICES` is a second set a year earlier, in two regions no one
 * else's invoices are in, each worked on by one person: the two principals
 * `checkMetricVisibility` compares, whose counts add up to the bypass
 * holder's over its period.
 */
import { SCOPES } from "../invoice-approval/capability.js";
import { DASHBOARD_READ_SCOPE } from "./capability.js";

export interface SeedInvoice {
  id: string;
  region: string;
  state: "draft" | "submitted" | "approved";
  /** ISO instant. */
  due_at: string;
  /** Subs that see the invoice. */
  members: readonly string[];
  /** Subs whose membership ended: they no longer see it. */
  revoked?: readonly string[];
}

export const ALICE = "usr_alice";
export const BOB = "usr_bob";

export const SEED_INVOICES: readonly SeedInvoice[] = [
  { id: "inv_01", region: "emea", state: "submitted", due_at: "2026-01-10T12:00:00Z", members: [ALICE, BOB] },
  { id: "inv_02", region: "emea", state: "draft", due_at: "2026-02-15T09:00:00Z", members: [ALICE] },
  { id: "inv_03", region: "apac", state: "submitted", due_at: "2026-02-20T09:00:00Z", members: [BOB] },
  // 1 March in Dubai, 28 February in UTC.
  { id: "inv_13", region: "emea", state: "submitted", due_at: "2026-02-28T21:00:00Z", members: [ALICE] },
  // Approved: not overdue, whatever its date.
  { id: "inv_04", region: "emea", state: "approved", due_at: "2026-03-05T09:00:00Z", members: [ALICE] },
  { id: "inv_05", region: "emea", state: "submitted", due_at: "2026-03-05T10:00:00Z", members: [ALICE] },
  { id: "inv_07", region: "apac", state: "submitted", due_at: "2026-03-12T10:00:00Z", members: [ALICE] },
  { id: "inv_06", region: "emea", state: "draft", due_at: "2026-03-20T10:00:00Z", members: [ALICE, BOB] },
  // 1 April in Dubai, 31 March in UTC.
  { id: "inv_10", region: "amer", state: "submitted", due_at: "2026-03-31T22:00:00Z", members: [BOB] },
  { id: "inv_08", region: "apac", state: "draft", due_at: "2026-04-02T10:00:00Z", members: [BOB] },
  // Alice's membership ended: only Bob sees it.
  { id: "inv_09", region: "apac", state: "submitted", due_at: "2026-04-25T10:00:00Z", members: [BOB], revoked: [ALICE] },
  { id: "inv_11", region: "amer", state: "draft", due_at: "2026-04-15T10:00:00Z", members: [BOB] },
  // Alice's membership ended and no one else works on it: only a bypass holder sees it.
  { id: "inv_15", region: "emea", state: "submitted", due_at: "2026-04-10T10:00:00Z", members: [], revoked: [ALICE] },
  { id: "inv_16", region: "unassigned", state: "draft", due_at: "2026-04-11T10:00:00Z", members: [BOB] },
  // 1 May in Dubai, 30 April in UTC.
  { id: "inv_12", region: "amer", state: "submitted", due_at: "2026-04-30T21:00:00Z", members: [BOB] },
  { id: "inv_14", region: "emea", state: "draft", due_at: "2026-05-10T10:00:00Z", members: [ALICE, BOB] },
];

export const DAVE = "usr_dave";
export const ERIN = "usr_erin";

/** Dave's invoices are all in latam and Erin's all in nordics, from June to July 2025. */
export const DISJOINT_INVOICES: readonly SeedInvoice[] = [
  { id: "inv_d1", region: "latam", state: "submitted", due_at: "2025-06-03T10:00:00Z", members: [DAVE] },
  { id: "inv_d2", region: "latam", state: "draft", due_at: "2025-06-17T10:00:00Z", members: [DAVE] },
  { id: "inv_d3", region: "latam", state: "approved", due_at: "2025-06-18T10:00:00Z", members: [DAVE] },
  { id: "inv_e1", region: "nordics", state: "submitted", due_at: "2025-06-09T10:00:00Z", members: [ERIN] },
  { id: "inv_e2", region: "nordics", state: "submitted", due_at: "2025-06-10T10:00:00Z", members: [ERIN] },
  { id: "inv_e3", region: "nordics", state: "draft", due_at: "2025-06-24T10:00:00Z", members: [ERIN] },
  { id: "inv_e4", region: "nordics", state: "submitted", due_at: "2025-07-02T10:00:00Z", members: [ERIN] },
];

export interface SeedFile {
  id: string;
  invoice_id: string;
  state: "reserved" | "quarantined" | "ready" | "rejected" | "blocked" | "missing";
  /** ISO instant the upload began: the time the count reads. */
  created_at: string;
  /** ISO instant the file was removed from its invoice. */
  deleted_at?: string;
}

/** Files on `SEED_INVOICES`, most of them from January to March 2026. */
export const SEED_FILES: readonly SeedFile[] = [
  { id: "fil_01", invoice_id: "inv_01", state: "ready", created_at: "2026-01-12T09:00:00Z" },
  { id: "fil_02", invoice_id: "inv_02", state: "quarantined", created_at: "2026-02-16T09:00:00Z" },
  { id: "fil_03", invoice_id: "inv_03", state: "ready", created_at: "2026-02-21T09:00:00Z" },
  { id: "fil_04", invoice_id: "inv_05", state: "ready", created_at: "2026-03-06T09:00:00Z" },
  // Still uploading: not on the invoice yet, so not counted.
  { id: "fil_05", invoice_id: "inv_05", state: "reserved", created_at: "2026-03-07T09:00:00Z" },
  // Removed from its invoice: not counted.
  { id: "fil_06", invoice_id: "inv_06", state: "ready", created_at: "2026-03-02T09:00:00Z", deleted_at: "2026-03-21T09:00:00Z" },
  // Blocked as malware: still on the invoice's list, so counted.
  { id: "fil_07", invoice_id: "inv_07", state: "blocked", created_at: "2026-03-13T09:00:00Z" },
  // On an invoice Alice no longer works on: only Bob counts it.
  { id: "fil_08", invoice_id: "inv_09", state: "ready", created_at: "2026-03-10T09:00:00Z" },
  // On an invoice no one works on: only a bypass holder counts it.
  { id: "fil_09", invoice_id: "inv_15", state: "ready", created_at: "2026-03-11T09:00:00Z" },
  // Refused at upload: not counted.
  { id: "fil_10", invoice_id: "inv_04", state: "rejected", created_at: "2026-03-06T10:00:00Z" },
  { id: "fil_11", invoice_id: "inv_14", state: "ready", created_at: "2026-05-11T09:00:00Z" },
];

/** Files on `DISJOINT_INVOICES`, in June and July 2025. */
export const DISJOINT_FILES: readonly SeedFile[] = [
  { id: "fil_d1", invoice_id: "inv_d1", state: "ready", created_at: "2025-06-04T09:00:00Z" },
  { id: "fil_d2", invoice_id: "inv_d2", state: "ready", created_at: "2025-06-18T09:00:00Z" },
  { id: "fil_e1", invoice_id: "inv_e1", state: "ready", created_at: "2025-06-10T09:00:00Z" },
  // Still uploading: not counted.
  { id: "fil_e2", invoice_id: "inv_e2", state: "reserved", created_at: "2025-06-11T09:00:00Z" },
  { id: "fil_e3", invoice_id: "inv_e3", state: "quarantined", created_at: "2025-06-25T09:00:00Z" },
  { id: "fil_e4", invoice_id: "inv_e4", state: "ready", created_at: "2025-07-03T09:00:00Z" },
];

/** A person or service that signs in, with the scopes its token carries. */
export interface SeedUser {
  sub: string;
  principal_type: "user" | "service";
  scopes: readonly string[];
}

/**
 * Who signs in. Every one may open the dashboard; Bob reads invoices and not
 * their files, so he is shown the overdue panels alone. The reporter is a
 * service holding the visibility bypass (`AUTHZ-13`): it counts every record.
 */
export const SEED_USERS = {
  alice: { sub: ALICE, principal_type: "user", scopes: [SCOPES.INVOICE_READ, SCOPES.FILE_READ, DASHBOARD_READ_SCOPE] },
  bob: { sub: BOB, principal_type: "user", scopes: [SCOPES.INVOICE_READ, DASHBOARD_READ_SCOPE] },
  /** Works on no invoice. */
  carol: { sub: "usr_carol", principal_type: "user", scopes: [SCOPES.INVOICE_READ, SCOPES.FILE_READ, DASHBOARD_READ_SCOPE] },
  dave: { sub: DAVE, principal_type: "user", scopes: [SCOPES.INVOICE_READ, SCOPES.FILE_READ, DASHBOARD_READ_SCOPE] },
  erin: { sub: ERIN, principal_type: "user", scopes: [SCOPES.INVOICE_READ, SCOPES.FILE_READ, DASHBOARD_READ_SCOPE] },
  reporter: {
    sub: "svc_billing_report",
    principal_type: "service",
    scopes: [SCOPES.INVOICE_READ, SCOPES.FILE_READ, SCOPES.VISIBILITY_BYPASS, DASHBOARD_READ_SCOPE],
  },
} as const satisfies Record<string, SeedUser>;

/** One statement run by the seeding connection (a superuser, which RLS does not bind). */
export type Run = (sql: string, values: readonly unknown[]) => Promise<unknown>;

/** Writes the seed with two statements: the invoices, then who works on them. */
export async function insertSeed(run: Run, invoices: readonly SeedInvoice[] = SEED_INVOICES): Promise<void> {
  await run(
    "INSERT INTO billing.invoices (id, state, region, due_at) SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::timestamptz[])",
    [invoices.map((i) => i.id), invoices.map((i) => i.state), invoices.map((i) => i.region), invoices.map((i) => i.due_at)],
  );
  const links = invoices.flatMap((i) => [
    ...i.members.map((sub) => ({ id: i.id, sub, revoked: false })),
    ...(i.revoked ?? []).map((sub) => ({ id: i.id, sub, revoked: true })),
  ]);
  await run(
    "INSERT INTO billing.invoice_members (invoice_id, user_sub, revoked_at) SELECT a, b, CASE WHEN c THEN now() END FROM unnest($1::text[], $2::text[], $3::boolean[]) AS t(a, b, c)",
    [links.map((l) => l.id), links.map((l) => l.sub), links.map((l) => l.revoked)],
  );
}

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

/** A synthetic object key under the domain's prefix, one per file id (`DATA-23`): two letters a character, padded. */
function objectKeyOf(id: string): string {
  const letters = [...id].flatMap((char) => [BASE32[char.charCodeAt(0) >> 5]!, BASE32[char.charCodeAt(0) & 31]!]).join("");
  if (letters.length > 26) throw new Error(`seed: the file id "${id}" is too long for an object key.`);
  return `billing/${letters.padEnd(26, "a")}`;
}

/** Writes files on invoices already seeded, with one statement: PDFs, confidential as their invoice. */
export async function insertSeedFiles(run: Run, files: readonly SeedFile[] = SEED_FILES): Promise<void> {
  const sniffed = (file: SeedFile): string | null => (file.state === "reserved" || file.state === "rejected" ? null : "application/pdf");
  await run(
    "INSERT INTO billing.files (id, governing_resource_type, governing_resource_id, object_key, declared_content_type, sniffed_content_type, byte_size, filename, state, data_class, created_at, deleted_at) " +
      "SELECT a, 'billing.invoice', b, c, 'application/pdf', d, 2048, e, f, 'confidential', g, h " +
      "FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::timestamptz[], $8::timestamptz[]) AS t(a, b, c, d, e, f, g, h)",
    [
      files.map((f) => f.id),
      files.map((f) => f.invoice_id),
      files.map((f) => objectKeyOf(f.id)),
      files.map(sniffed),
      files.map((f) => `${f.id}.pdf`),
      files.map((f) => f.state),
      files.map((f) => f.created_at),
      files.map((f) => f.deleted_at ?? null),
    ],
  );
}
