/**
 * The fixture's ports and origins; the specs and the stack share them. Each
 * Playwright worker stands its own stack (`stack-process.ts`), so each takes
 * its own block of ten loopback ports, from 4310 up by its parallel index
 * (TEST_PARALLEL_INDEX, which Playwright sets in a worker), and hands its
 * base to the stack it starts as JOURNEY_PORT_BASE. Only the block differs
 * between workers: no page or screenshot shows a port.
 */
// eslint-disable-next-line actionspace/no-raw-env -- the port block is the worker's, which only its environment names
const env = process.env;
export const JOURNEY_PORT_BASE = Number(env["JOURNEY_PORT_BASE"] ?? String(4310 + 10 * Number(env["TEST_PARALLEL_INDEX"] ?? "0")));
if (!Number.isInteger(JOURNEY_PORT_BASE) || JOURNEY_PORT_BASE < 1024 || JOURNEY_PORT_BASE > 65_520) {
  throw new Error(`the journeys' port base is a port from 1024 to 65520, not ${String(JOURNEY_PORT_BASE)}`);
}
export const KERNEL_PORT = JOURNEY_PORT_BASE;
export const APP_PORT = JOURNEY_PORT_BASE + 1;
export const IDP_PORT = JOURNEY_PORT_BASE + 2;
export const HEALTH_PORT = JOURNEY_PORT_BASE + 9;
export const ISSUER = `https://localhost:${String(KERNEL_PORT)}`;
export const APP_BASE = `https://localhost:${String(APP_PORT)}`;
export const IDP_BASE = `http://127.0.0.1:${String(IDP_PORT)}`;
export const GOOGLE_CLIENT_ID = "kernel-fixture.apps.googleusercontent.test";
export const GOOGLE_CLIENT_SECRET = "fixture-google-client-secret";
export const ADMIN = {
  sub: "fixture-admin-1",
  email: "admin@example.com",
  hd: "example.com",
  name: "Fixture Admin",
} as const;
/*
 * The fixture's kernel subjects are `usr_` and a canonical ULID, as every
 * subject the kernel mints is (`IDN-08`), so the kernel's input rules take
 * them. Each is fixed, so a page or screenshot that shows one stays the same;
 * at the largest ULID timestamp, so they sort after anyone a sign-in creates;
 * and numbered in the order of the people's names, so pages that list people
 * by subject list them in that order.
 */
export const ADMIN_SUBJECT = "usr_7ZZZZZZZZZ0000000000000003";
type Role = "invoices.member" | "invoices.writer" | "invoices.reader" | "invoices.watcher";
/**
 * The people the journeys sign in as, by kernel subject: each one's name, which
 * is their display name and their email's local part (`stack.ts`
 * `journeyPerson`), and the invoices role they hold. The stack seeds each one,
 * and the identity stand-in signs in the one the browser names (`support.ts`
 * `signInApp`). Each role's scopes are the stack's (`JOURNEY_APP` in `stack.ts`).
 */
export const PEOPLE: Readonly<Record<string, { name: string; role: Role }>> = {
  usr_7ZZZZZZZZZ0000000000000001: { name: "usr_build", role: "invoices.member" },
  usr_7ZZZZZZZZZ0000000000000002: { name: "usr_create_form", role: "invoices.member" },
  usr_7ZZZZZZZZZ0000000000000004: { name: "usr_live_a", role: "invoices.member" },
  usr_7ZZZZZZZZZ0000000000000005: { name: "usr_live_b", role: "invoices.member" },
  usr_7ZZZZZZZZZ0000000000000006: { name: "usr_read_only", role: "invoices.reader" },
  usr_7ZZZZZZZZZ0000000000000007: { name: "usr_soak_writer", role: "invoices.member" },
  usr_7ZZZZZZZZZ0000000000000008: { name: "usr_task_maintainer", role: "invoices.watcher" },
  usr_7ZZZZZZZZZ0000000000000009: { name: "usr_task_requester", role: "invoices.watcher" },
  usr_7ZZZZZZZZZ000000000000000A: { name: "usr_task_sponsor", role: "invoices.watcher" },
  usr_7ZZZZZZZZZ000000000000000B: { name: "usr_task_stranger", role: "invoices.watcher" },
  usr_7ZZZZZZZZZ000000000000000C: { name: "usr_writer", role: "invoices.writer" },
};
/** The subject of the one of `PEOPLE` with this name: the specs sign in and find people by name. */
export function subjectOf(name: string): string {
  const found = Object.entries(PEOPLE).find(([, person]) => person.name === name);
  if (found === undefined) throw new Error(`${name} is not one of the journeys' people`);
  return found[0];
}
/** The one of `PEOPLE` whose role the stack seeds as an automatic grant's (`AUTHZ-14`), tagged Automatic on the Authorization page. */
export const AUTOMATIC_PERSON = "usr_7ZZZZZZZZZ0000000000000006";
/** The cookie, on the identity stand-in's origin, naming the person it signs in; absent, the fixture admin. */
export const PERSON_COOKIE = "fixture_person";
