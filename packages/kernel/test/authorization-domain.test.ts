/**
 * The Authorization listing (`domain/authorization.ts`) from a store's rows:
 * who is waiting (the latest sign-in per person and app, with no role there,
 * not removed and not dismissed since), who is removed (a mark on an app they
 * hold no role in), what `q` narrows, and the `404` for a subject the kernel
 * does not hold. The store's SQL is proved by the live tier.
 */

import { NotFound } from "@yourfriendaaron/capability";
import { describe, expect, it } from "vitest";
import { listAuthorization, readPersonAuthorization } from "../src/domain/authorization.js";
import type { AuthorizationApp } from "../src/domain/authorization.js";
import type {
  AccessGrantRow,
  AccessInviteListRow,
  AccessMarkRow,
  AccessPersonRow,
  AccessSignInRow,
  AccessStore,
} from "../src/db/identity/access.js";

const NOTES = "https://notes.fixture.test";
const CALENDAR = "https://calendar.fixture.test";
const resourceApp = (resource: string) => (resource === NOTES ? "notes" : resource === CALENDAR ? "calendar" : undefined);

const APPS: AuthorizationApp[] = [
  { name: "notes", label: "Notes", roles: [{ name: "notes.user", label: "notes access", scopes: ["notes:read"] }] },
  { name: "calendar", label: "Calendar", roles: [{ name: "calendar.viewer", label: "calendar viewer", scopes: ["calendar:read"] }] },
];

const at = (iso: string) => new Date(`2026-10-${iso}Z`);

function person(subject: string, email: string, displayName?: string): AccessPersonRow {
  return { subject, email, displayName, firstSeenAt: at("01T09:00:00"), lastSeenAt: at("20T09:00:00"), kernelAdmin: false };
}

interface Rows {
  people: AccessPersonRow[];
  grants: AccessGrantRow[];
  invites: AccessInviteListRow[];
  marks: AccessMarkRow[];
  signIns: AccessSignInRow[];
  signInsOf?: AccessSignInRow[];
}

/** The read half of the store over fixed rows; the person filter is the store's own. */
function store(rows: Rows): AccessStore {
  return {
    listPeople: async (subject?: string) => rows.people.filter((row) => subject === undefined || row.subject === subject),
    listGrants: async (subject?: string) => rows.grants.filter((row) => subject === undefined || row.subject === subject),
    listInvites: async () => rows.invites,
    listMarks: async (subject?: string) => rows.marks.filter((row) => subject === undefined || row.subject === subject),
    listLatestSignIns: async () => rows.signIns,
    listSignInsOf: async () => rows.signInsOf ?? [],
  } as unknown as AccessStore;
}

function grant(subject: string, app: string, role: string): AccessGrantRow {
  return { subject, appName: app, appId: `app_${app}`, roleName: role, roleId: `role_${role}`, grantedBy: "usr_admin", grantedByLabel: "Ada", grantedAt: at("02T09:00:00") };
}

function mark(subject: string, app: string, marks: { removedAt?: string; dismissedAt?: string }): AccessMarkRow {
  return {
    subject,
    appName: app,
    removedBy: marks.removedAt === undefined ? undefined : "usr_admin",
    removedByLabel: marks.removedAt === undefined ? undefined : "Ada",
    removedAt: marks.removedAt === undefined ? undefined : at(marks.removedAt),
    dismissedAt: marks.dismissedAt === undefined ? undefined : at(marks.dismissedAt),
  };
}

const ALICE = "usr_alice";
const BOB = "usr_bob";
const CAROL = "usr_carol";
const DAN = "usr_dan";

const ROWS: Rows = {
  people: [person(ALICE, "alice@fixture.test", "Alice"), person(BOB, "bob@fixture.test"), person(CAROL, "carol@fixture.test"), person(DAN, "dan@fixture.test")],
  grants: [grant(ALICE, "notes", "notes.user")],
  invites: [
    { id: "inv_1", appName: "calendar", email: "eve@fixture.test", roleName: "calendar.viewer", invitedBy: "usr_admin", invitedByLabel: "Ada", invitedAt: at("19T09:00:00") },
  ],
  marks: [
    // Carol was removed from notes; Dan's calendar sign-in was dismissed before he signed in again.
    mark(CAROL, "notes", { removedAt: "18T09:00:00" }),
    mark(DAN, "calendar", { dismissedAt: "15T09:00:00" }),
    // Bob's notes sign-in was dismissed after it.
    mark(BOB, "notes", { dismissedAt: "21T09:00:00" }),
  ],
  signIns: [
    // Alice holds notes, so her sign-in waits on nothing; her calendar one waits.
    { subject: ALICE, resource: NOTES, at: at("20T09:00:00") },
    { subject: ALICE, resource: CALENDAR, at: at("20T10:00:00") },
    // Bob: two calendar sign-ins (the newer one is listed), a dismissed notes one.
    { subject: BOB, resource: CALENDAR, at: at("10T09:00:00") },
    { subject: BOB, resource: CALENDAR, at: at("12T09:00:00") },
    { subject: BOB, resource: NOTES, at: at("20T09:00:00") },
    // Carol was removed from notes: her later sign-in there is not a request.
    { subject: CAROL, resource: NOTES, at: at("20T09:00:00") },
    // Dan signed in after his dismissal, so he is listed again.
    { subject: DAN, resource: CALENDAR, at: at("16T09:00:00") },
    // An audience no app holds is nobody's request.
    { subject: DAN, resource: "https://gone.fixture.test", at: at("16T09:00:00") },
  ],
};

describe("the Authorization listing", () => {
  it("lists who waits, who was removed, and each person's roles", async () => {
    const listing = await listAuthorization(store(ROWS), { apps: APPS, resourceApp });
    expect(listing.waiting.map((row) => [row.subject, row.app, row.signed_in_at])).toEqual([
      [ALICE, "calendar", "2026-10-20T10:00:00.000Z"],
      [DAN, "calendar", "2026-10-16T09:00:00.000Z"],
      [BOB, "calendar", "2026-10-12T09:00:00.000Z"],
    ]);
    expect(listing.removed.map((row) => [row.subject, row.app, row.removed_by_label])).toEqual([[CAROL, "notes", "Ada"]]);
    expect(listing.people.find((row) => row.subject === ALICE)?.roles).toEqual([
      {
        app: "notes",
        role: "notes.user",
        grant_id: expect.any(String),
        granted_by: "usr_admin",
        granted_by_label: "Ada",
        granted_at: "2026-10-02T09:00:00.000Z",
      },
    ]);
    expect(listing.invited.map((row) => row.email)).toEqual(["eve@fixture.test"]);
  });

  it("does not list someone removed from an app they hold a role in again", async () => {
    const listing = await listAuthorization(store({ ...ROWS, grants: [...ROWS.grants, grant(CAROL, "notes", "notes.user")] }), {
      apps: APPS,
      resourceApp,
    });
    expect(listing.removed).toEqual([]);
  });

  it("lists no kernel administrator as waiting or removed: no change is offered for them", async () => {
    const administrators = new Set([ALICE, CAROL]);
    const people = ROWS.people.map((row) => ({ ...row, kernelAdmin: administrators.has(row.subject) }));
    const listing = await listAuthorization(store({ ...ROWS, people }), { apps: APPS, resourceApp });
    expect(listing.waiting.map((row) => row.subject)).toEqual([DAN, BOB]);
    expect(listing.removed).toEqual([]);
    expect(listing.people.filter((row) => row.kernel_admin).map((row) => row.subject)).toEqual([ALICE, CAROL]);
  });

  it("narrows the people and invites by `q`, never the waiting list", async () => {
    const listing = await listAuthorization(store(ROWS), { apps: APPS, resourceApp, q: "ALI" });
    expect(listing.people.map((row) => row.subject)).toEqual([ALICE]);
    expect(listing.invited).toEqual([]);
    expect(listing.waiting).toHaveLength(3);
  });
});

describe("a person's Authorization", () => {
  it("is their slice, with their sign-ins to apps the plane manages", async () => {
    const page = await readPersonAuthorization(
      store({
        ...ROWS,
        signInsOf: [
          { subject: BOB, resource: CALENDAR, at: at("12T09:00:00") },
          { subject: BOB, resource: "https://gone.fixture.test", at: at("11T09:00:00") },
        ],
      }),
      { apps: APPS, resourceApp, subject: BOB },
    );
    expect(page.person.subject).toBe(BOB);
    expect(page.waiting.map((row) => row.app)).toEqual(["calendar"]);
    expect(page.sign_ins).toEqual([{ app: "calendar", at: "2026-10-12T09:00:00.000Z" }]);
  });

  it("is a 404 for a subject the kernel does not hold", async () => {
    await expect(readPersonAuthorization(store(ROWS), { apps: APPS, resourceApp, subject: "usr_nobody" })).rejects.toBeInstanceOf(NotFound);
  });
});
