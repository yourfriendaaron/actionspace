/**
 * Authorization: the one admin page over every app's people and roles, and a
 * person's own page, inside the admin shell, server-rendered. Its one script
 * is the people directory's (`people-directory-script.ts`), served
 * same-origin and only with a directory configured; without it every action
 * works as a plain form. Invite an address to an app role; see every person against every
 * app in one matrix and change or remove their role in a cell; grant or
 * dismiss someone who signed in to an app they hold no role in; grant again
 * someone removed; cancel an invite; read what each app's roles let a person
 * do; and give screens an app role.
 *
 * - A matrix cell is one select, the same in every state: "No access", then
 *   the app's roles by the labels their definitions declare. A row's selects
 *   post through one form with one Save and Cancel, which show only while the
 *   row differs from what it loaded (CSS `:has()`; always without it):
 *   choosing a role applies nothing. A cell the page offers no change in
 *   shows the role where the select would, with its reason on hover and focus.
 *   Holding no role reads "Invited as <role>" in place of "No access" while an
 *   invite to that app is pending for the person's address, on the matrix and
 *   the person's page alike; saving a role there consumes the invite.
 *
 * - It renders what `list_authorization` and `read_person_authorization`
 *   returned and decides nothing (`DSN-10`): an app is a column because its
 *   definition is listed, with no code per app.
 * - Every change is a same-origin form POST (`authorization-admin.ts`). Each
 *   form carries the revision of the cell or row it was read at
 *   (`cellRevision`, `screenRevision`), so a form whose state has since moved
 *   is refused (`409`), not applied to a state its reader never saw.
 * - Removing a person's role asks first without a script: a row saved with
 *   "No access" for a held role answers with the page holding the
 *   confirmation under that row, which holds the real POST.
 * - Kernel administrators are marked and offered no change: the kernel's own
 *   role is made by an operator command or `grant_role`.
 * - No machine identifier is human-facing text (`DSN-07`): people are their
 *   name or address, apps and roles their definitions' labels; who acted is
 *   named by the kernel, or reads as an operator or as someone the kernel no
 *   longer holds. An error's correlation id shows through `ScreenState`'s
 *   diagnostic form (`DSN-09`).
 *
 * SECURITY (`SEC-07`): every value — a display name or address included — is a
 * React child or attribute, so React escapes it; no `dangerouslySetInnerHTML`,
 * inline `<style>` or inline `<script>` (`script-src 'self'`).
 */

import {
  Button,
  Column,
  Grid,
  Heading,
  InlineNotification,
  Link,
  Select,
  SelectItem,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableHeader,
  TableRow,
  Tag,
  TextInput,
} from "@carbon/react";
import { isAutomaticGranter } from "@yourfriendaaron/capability/automatic-grant";
import { ScreenState } from "@yourfriendaaron/design-system";
import type { ReactElement, ReactNode } from "react";
import { ADMIN_AUTHORIZATION_PATH, adminDocument } from "./admin-shell.js";
import type { AdminNavItem } from "./admin-shell.js";
import { formatInstant } from "./spend-page.js";
import { FeedList } from "./feed.js";
import { EmptySection, SectionTile } from "./admin-section.js";
import type { FeedRowDisplay } from "./feed.js";

/** The page's one path; the sign-in callback may return here. */
export const AUTHORIZATION_PAGE_PATH = ADMIN_AUTHORIZATION_PATH;

/** Where a person's page lives, under the page's path. */
export const AUTHORIZATION_PEOPLE_PATH = `${AUTHORIZATION_PAGE_PATH}/people`;

/** A person's page. */
export function personPath(subject: string): string {
  return `${AUTHORIZATION_PEOPLE_PATH}/${encodeURIComponent(subject)}`;
}

/** The change routes, one per action. */
export const AUTHORIZATION_ACTIONS = {
  invite: `${AUTHORIZATION_PAGE_PATH}/invite`,
  set: `${AUTHORIZATION_PAGE_PATH}/set`,
  dismiss: `${AUTHORIZATION_PAGE_PATH}/dismiss`,
  cancel: `${AUTHORIZATION_PAGE_PATH}/cancel`,
  grantScreen: `${AUTHORIZATION_PAGE_PATH}/grant-screen`,
  removeScreen: `${AUTHORIZATION_PAGE_PATH}/remove-screen`,
  removeAll: `${AUTHORIZATION_PAGE_PATH}/remove-all-access`,
  endSessions: `${AUTHORIZATION_PAGE_PATH}/end-sessions`,
} as const;

/** The prefixes of a cell's form fields: `role:<app>` and `revision:<app>`. */
export const CELL_ROLE_FIELD = "role:";
export const CELL_REVISION_FIELD = "revision:";

/** The `confirm` value that holds a row's confirmation, whose changes the `change` query names: `+` is no app's name. */
export function changesConfirm(subject: string): string {
  return `${subject}:+`;
}

/** The `confirm` value that holds a person's "Remove all access" confirmation: `*` is no app's name. */
export function removeAllConfirm(subject: string): string {
  return `${subject}:*`;
}

/** The `confirm` value that holds a person's "Sign out everywhere" confirmation. */
export function endSessionsConfirm(subject: string): string {
  return `${subject}:sessions`;
}

export type AuthorizationAction = keyof typeof AUTHORIZATION_ACTIONS;

/** The people directory search the invite form's script reads (`people-directory-admin.ts`). */
export const DIRECTORY_SEARCH_PATH = `${AUTHORIZATION_PAGE_PATH}/directory`;

/** The invite form's people directory script. */
export const DIRECTORY_SCRIPT_PATH = `${AUTHORIZATION_PAGE_PATH}/directory.js`;

/** Where a change returns: this page, a person's page, or Home. */
export type AuthorizationReturn = "page" | "person" | "home";

export const AUTHORIZATION_RETURNS: readonly AuthorizationReturn[] = ["page", "person", "home"];

/** What a done change says it did, carried in the redirect's `done`. */
export const AUTHORIZATION_DONE = [
  "invited",
  "renewed",
  "invitedGranted",
  "granted",
  "changed",
  "removed",
  "dismissed",
  "cancelled",
  "screenGranted",
  "screenRemoved",
  "allRemoved",
  "sessionsEnded",
  "saved",
] as const;

export type AuthorizationDone = (typeof AUTHORIZATION_DONE)[number];

export function isAuthorizationDone(value: string | undefined): value is AuthorizationDone {
  return value !== undefined && (AUTHORIZATION_DONE as readonly string[]).includes(value);
}

/** `list_authorization`'s output, as the pages read it. */
export interface AuthorizationAppView {
  name: string;
  label: string;
  roles: { name: string; label: string; description?: string | undefined; scopes: string[] }[];
}

export interface AuthorizationPersonView {
  subject: string;
  email: string;
  display_name?: string | undefined;
  first_sign_in_at: string;
  last_sign_in_at: string;
  kernel_admin: boolean;
  /** The version "Remove all access" carries, so a removal read before any change since is refused. */
  access_version: string;
  /** Their kernel roles, which the confirmation names because the app columns do not show them. */
  kernel_roles: string[];
  roles: {
    app: string;
    role: string;
    grant_id: string;
    granted_by: string;
    granted_by_label?: string | undefined;
    granted_at: string;
  }[];
}

export interface AuthorizationInviteView {
  invite_id: string;
  email: string;
  display_name?: string | undefined;
  app: string;
  role: string;
  invited_by: string;
  invited_by_label?: string | undefined;
  invited_at: string;
}

export interface AuthorizationWaitingView {
  subject: string;
  email: string;
  display_name?: string | undefined;
  app: string;
  signed_in_at: string;
}

export interface AuthorizationRemovedView {
  subject: string;
  email: string;
  display_name?: string | undefined;
  app: string;
  removed_by: string;
  removed_by_label?: string | undefined;
  removed_at: string;
}

export interface AuthorizationView {
  apps: AuthorizationAppView[];
  people: AuthorizationPersonView[];
  invited: AuthorizationInviteView[];
  waiting: AuthorizationWaitingView[];
  removed: AuthorizationRemovedView[];
}

/** `read_person_authorization`'s output. */
export interface PersonAuthorizationView {
  apps: AuthorizationAppView[];
  person: AuthorizationPersonView;
  invited: AuthorizationInviteView[];
  waiting: AuthorizationWaitingView[];
  removed: AuthorizationRemovedView[];
  sign_ins: { app: string; at: string }[];
}

/** A display, as the Screens section reads it. */
export interface ScreenView {
  display_id: string;
  name: string;
  app: string;
  /** `null` while the screen is active. */
  suspended_at: string | null;
  /** `null` while the screen is not revoked. */
  revoked_at: string | null;
  /** The app roles granted to it now. */
  roles: string[];
}

/** The slice of a listing a cell's revision is read from. */
export interface CellState {
  people: readonly AuthorizationPersonView[];
  waiting: readonly AuthorizationWaitingView[];
  removed: readonly AuthorizationRemovedView[];
}

/**
 * A person's cell on one app as a form reads it: the roles they hold there
 * and when each was granted, their latest waiting sign-in and their removal.
 * Any change to the cell, a role granted again included, changes it.
 */
export function cellRevision(state: CellState, subject: string, app: string): string {
  const roles = (state.people.find((person) => person.subject === subject)?.roles ?? [])
    .filter((role) => role.app === app)
    .map((role) => `${role.role}@${role.granted_at}`)
    .sort()
    .join(",");
  const waiting = state.waiting.find((row) => row.subject === subject && row.app === app)?.signed_in_at ?? "";
  const removed = state.removed.find((row) => row.subject === subject && row.app === app)?.removed_at ?? "";
  return `r=${roles};w=${waiting};x=${removed}`;
}

/** A screen's revision: the app roles it holds now, never empty so a form always carries one. */
export function screenRevision(roles: readonly string[]): string {
  return `r=${[...roles].sort().join(",")}`;
}

/** What a request produced beside the listing: a confirmation, or a refusal mapped from the error's `code` (`ERR-03`). */
export type AuthorizationNotice =
  | { kind: "done"; done: AuthorizationDone }
  | { kind: "denied" }
  | { kind: "signedOut" }
  | { kind: "notManaged" }
  | { kind: "stale"; detail: string | undefined }
  | { kind: "invalidEmail"; message: string }
  | { kind: "unknownPerson" }
  | { kind: "personNotFound" }
  | { kind: "unknownScreen" }
  | { kind: "incomplete" }
  | { kind: "frozen" }
  | { kind: "overLimit"; retryAfterSeconds: number }
  | { kind: "error" };

const DONE_COPY: Readonly<Record<AuthorizationDone, string>> = {
  invited: "Invited. They get the role the first time they sign in.",
  renewed: "The invite is renewed. They get the role the first time they sign in.",
  invitedGranted: "They have signed in before, so the role is granted now. It applies at their next sign-in.",
  granted: "Role granted. It applies at their next sign-in.",
  changed: "Role changed. It applies at their next sign-in; their other apps are unchanged.",
  removed: "Access removed. They lose that app within 15 minutes; their data stays.",
  dismissed: "Dismissed. They are listed again if they sign in to that app again.",
  cancelled: "The invite is cancelled.",
  screenGranted: "Granted. The screen reads what the role allows from its next token, within five minutes.",
  screenRemoved: "Removed. The screen loses what the role allows within five minutes.",
  allRemoved:
    "All access removed: every role, every pending invite and every signed-in session. A sign-in they already hold works for at most 15 more minutes; their data stays.",
  saved: "Saved. Each change applies at their next sign-in; access removed ends within 15 minutes, and their data stays.",
  sessionsEnded:
    "Signed out everywhere. Their next page or app asks them to sign in again; an app they already have open works for at most 15 more minutes. Every role stays. Their identity provider sign-in was not ended: on a lost device or a compromised account, end it there too, or remove all access.",
};

/**
 * The sign-out words where the identity provider's verifier proves a fresh
 * login after the cut-off (`IDN-10a`); elsewhere the provider's sign-in
 * stands and the words say so.
 */
const SESSIONS_ENDED_FRESH = {
  done: "Signed out everywhere. Their next page or app asks them to sign in again; an app they already have open works for at most 15 more minutes. Every role stays. Their next sign-in asks for their credentials at the identity provider, even on a device still signed in there, unless that device signs in to the provider without asking, as a device joined to your organisation can: disable such a device at the identity provider. For a compromised account, end it there too, or remove all access.",
  confirm:
    "Their next sign-in asks for their credentials at the identity provider, even on a device still signed in there, unless that device signs in to the provider without asking, as a device joined to your organisation can: disable such a device at the identity provider. Their identity provider sign-in itself is not ended, so for a compromised account end it there too, or remove all access.",
  lead: "Ends their kernel session and app sign-ins; every role stays. Their next sign-in asks for their credentials at the identity provider; a device that signs in there without asking must be disabled there. For a compromised account, end it there too or remove all access.",
};

const SESSIONS_ENDED_STANDING = {
  confirm:
    "Their identity provider sign-in is not ended, so on a device still signed in there they can sign straight back in: for a lost device or a compromised account, end it at the identity provider too, or remove all access.",
  lead: "Ends their kernel session and app sign-ins; every role stays. Their identity provider sign-in stands, so for a lost device or a compromised account, end it there too or remove all access.",
};

/** The words for a role, or for what its scopes allow when it has no description. */
export function roleWords(role: { description?: string | undefined; scopes: readonly string[] }): string {
  if (role.description !== undefined) return role.description;
  const words = role.scopes.map((scope) => scope.slice(scope.indexOf(":") + 1).replace(/[._]/g, " "));
  return words.length === 0 ? "Nothing yet." : `Can ${words.join(", ")}.`;
}

/** A person as the reader knows them. */
function nameOf(row: { display_name?: string | undefined; email: string }): string {
  return row.display_name ?? row.email;
}

/** Who acted on a row, never their subject (`DSN-07`). */
function actorOf(subject: string, label: string | undefined): string {
  if (label !== undefined) return label;
  return subject.startsWith("operator:") ? "an operator command" : "someone the kernel no longer holds";
}

function appOf(apps: readonly AuthorizationAppView[], name: string): AuthorizationAppView | undefined {
  return apps.find((app) => app.name === name);
}

function appLabelOf(apps: readonly AuthorizationAppView[], name: string): string {
  return appOf(apps, name)?.label ?? "Another app";
}

function roleLabelOf(apps: readonly AuthorizationAppView[], app: string, role: string): string {
  return appOf(apps, app)?.roles.find((candidate) => candidate.name === role)?.label ?? "a role";
}

function noticeOf(notice: AuthorizationNotice, correlationId: string, freshLogin: boolean): ReactNode {
  const error = (detail: string) => <ScreenState state={{ kind: "error", correlationId, detail }} />;
  switch (notice.kind) {
    case "done":
      return <InlineNotification kind="success" lowContrast hideCloseButton title="Done" subtitle={notice.done === "sessionsEnded" && freshLogin ? SESSIONS_ENDED_FRESH.done : DONE_COPY[notice.done]} />;
    case "denied":
      return (
        <ScreenState
          state={{ kind: "denied", detail: "Authorization is managed by kernel administrators. An administrator can grant access." }}
        />
      );
    case "notManaged":
      return (
        <ScreenState
          state={{ kind: "denied", detail: "The change was not made. A kernel administrator's roles are not changed on this page." }}
        />
      );
    case "signedOut":
      return error("Sign in to continue: your session has ended. Sign in again, then retry.");
    case "stale":
      return error(
        `${notice.detail === undefined ? "" : `${notice.detail} `}Authorization changed since this page loaded. Nothing was changed. Review the page and try again.`,
      );
    case "invalidEmail":
      return error(`The invite was not sent. ${notice.message}`);
    case "unknownPerson":
      return error("That person, app or role is not known to the kernel. Nothing was changed. Reload the page.");
    case "personNotFound":
      return error("No person the kernel holds is at this link. Open them from Authorization's list of people.");
    case "unknownScreen":
      return error("The change was not made. That screen is not enrolled any more. Reload the page.");
    case "incomplete":
      return error("The change was not made. The form was incomplete. Reload the page and try again.");
    case "frozen":
      return <ScreenState state={{ kind: "frozen" }} />;
    case "overLimit":
      return <ScreenState state={{ kind: "overLimit", retryAfterSeconds: notice.retryAfterSeconds }} />;
    case "error":
      return error("The page could not be loaded or the change could not be made. Try again.");
  }
}

function Hidden({ name, value }: { name: string; value: string }) {
  return <input type="hidden" name={name} value={value} />;
}

/** One action: a form holding its fields and one button. */
function ActionForm({
  action,
  fields,
  label,
  kind,
  ariaLabel,
  children,
}: {
  action: AuthorizationAction;
  fields: Record<string, string>;
  label: string;
  kind: "primary" | "ghost" | "danger" | "tertiary";
  ariaLabel: string;
  children?: ReactNode;
}) {
  return (
    <form method="post" action={AUTHORIZATION_ACTIONS[action]} className="admin-actions__form">
      {Object.entries(fields).map(([name, value]) => (
        <Hidden key={name} name={name} value={value} />
      ))}
      {children}
      <Button kind={kind} size="sm" type="submit" aria-label={ariaLabel}>
        {label}
      </Button>
    </form>
  );
}

/**
 * A person's "Remove all access": a first press that asks, then the
 * confirmation inline, holding the POST with their access version. A kernel
 * administrator is offered none: that role is removed on its own.
 */
function RemoveAll({ view, shared }: { view: PersonAuthorizationView; shared: Shared }) {
  const person = view.person;
  if (person.kernel_admin) return null;
  const name = nameOf(person);
  const holds = person.roles.length > 0 || person.kernel_roles.length > 0 || view.invited.length > 0;
  const kernelRoles =
    person.kernel_roles.length === 0 ? "" : ` Their kernel roles go too: ${person.kernel_roles.join(", ")}.`;
  const fields = { subject: person.subject, revision: person.access_version, return: "person" };
  const confirming = shared.confirm === removeAllConfirm(person.subject);
  return (
    <SectionTile title="Remove all access">
      {confirming ? (
        <div className="admin-confirm" role="group" aria-label={`Confirm removing all of ${name}'s access`}>
          <p className="cds--type-body-compact-01">
            {`Remove all of ${name}'s access? Every role in every app and every pending invite is removed, and every signed-in session ends. A sign-in they already hold works for at most 15 more minutes; their data stays.${kernelRoles}`}
          </p>
          <div className="admin-actions">
            <ActionForm
              action="removeAll"
              fields={{ ...fields, confirmed: "1" }}
              label="Remove all access"
              kind="danger"
              ariaLabel={`Remove all access for ${name}`}
            />
            <Button kind="ghost" size="sm" href={shared.here}>
              Keep
            </Button>
          </div>
        </div>
      ) : (
        <>
          <p className="cds--type-body-01">
            {holds
              ? "For someone leaving, or an account that may be compromised: every role, invite and session at once."
              : "They hold no role or invite; this still ends every signed-in session."}
          </p>
          <div className="admin-actions">
            <ActionForm action="removeAll" fields={fields} label="Remove all access…" kind="danger" ariaLabel={`Remove all access for ${name}…`} />
          </div>
        </>
      )}
    </SectionTile>
  );
}

/**
 * A person's "Sign out everywhere": a first press that asks, then the
 * confirmation inline, naming them. Offered for everyone, a kernel
 * administrator included: nothing is removed, and they sign in again.
 */
function EndSessions({ view, shared }: { view: PersonAuthorizationView; shared: Shared }) {
  const person = view.person;
  const name = nameOf(person);
  const fields = { subject: person.subject, return: "person" };
  const confirming = shared.confirm === endSessionsConfirm(person.subject);
  const words = shared.freshLogin ? SESSIONS_ENDED_FRESH : SESSIONS_ENDED_STANDING;
  return (
    <SectionTile title="Sign out everywhere">
      {confirming ? (
        <div className="admin-confirm" role="group" aria-label={`Confirm signing ${name} out everywhere`}>
          <p className="cds--type-body-compact-01">
            {`Sign ${name} out everywhere? Their kernel session and their app sign-ins end, and their next page or app asks them to sign in again. An app they already have open works for at most 15 more minutes. Every role and invite stays. ${words.confirm} Apps acting for them under a stored consent and cloud agents working on their requests or mandates keep acting.`}
          </p>
          <div className="admin-actions">
            <ActionForm
              action="endSessions"
              fields={{ ...fields, confirmed: "1" }}
              label="Sign out everywhere"
              kind="danger"
              ariaLabel={`Sign ${name} out everywhere`}
            />
            <Button kind="ghost" size="sm" href={shared.here}>
              Keep
            </Button>
          </div>
        </div>
      ) : (
        <>
          <p className="cds--type-body-01">
            {words.lead}
          </p>
          <div className="admin-actions">
            <ActionForm action="endSessions" fields={fields} label="Sign out everywhere…" kind="danger" ariaLabel={`Sign ${name} out everywhere…`} />
          </div>
        </>
      )}
    </SectionTile>
  );
}

/** A select of the roles a grant may give, the first chosen. */
function RoleSelect({ id, name, label, roles }: { id: string; name: string; label: string; roles: readonly { name: string; label: string }[] }) {
  return (
    <Select id={id} name={name} size="sm" labelText={label} hideLabel inline defaultValue={roles[0]?.name ?? ""}>
      {roles.map((role) => (
        <SelectItem key={role.name} value={role.name} text={role.label} />
      ))}
    </Select>
  );
}

/**
 * Grant one of an app's roles to a person who holds none there: a waiting
 * sign-in, a removed person, or Home's panel. Posts to the set route.
 */
export function GrantForm({
  apps,
  state,
  subject,
  app,
  name,
  label,
  back,
}: {
  apps: readonly AuthorizationAppView[];
  state: CellState;
  subject: string;
  app: string;
  name: string;
  label: string;
  back: AuthorizationReturn;
}): ReactElement {
  const roles = appOf(apps, app)?.roles ?? [];
  const appLabel = appLabelOf(apps, app);
  return (
    <ActionForm
      action="set"
      fields={{ subject, [cellRevisionField(app)]: cellRevision(state, subject, app), return: back }}
      label={label}
      kind="primary"
      ariaLabel={`${label} ${name} (${appLabel})`}
    >
      {roles.length > 1 ? (
        <RoleSelect id={`grant-${back}-${subject}-${app}`} name={cellRoleField(app)} label={`Role for ${name} in ${appLabel}`} roles={roles} />
      ) : (
        <Hidden name={cellRoleField(app)} value={roles[0]?.name ?? ""} />
      )}
    </ActionForm>
  );
}

function Person({ row, children }: { row: { display_name?: string | undefined; email: string }; children?: ReactNode }) {
  return (
    <div className="admin-person">
      <span className="admin-person__name">
        {nameOf(row)}
        {children}
      </span>
      {row.display_name === undefined ? null : <span className="admin-person__detail">{row.email}</span>}
    </div>
  );
}

function When({ at, by }: { at: string; by?: string }) {
  return (
    <div className="admin-person">
      <span>{formatInstant(at)}</span>
      {by === undefined ? null : <span className="admin-person__detail">{`by ${by}`}</span>}
    </div>
  );
}

function SectionTable({
  title,
  description,
  headers,
  hidden = [],
  empty,
  children,
}: {
  title: string;
  description: string;
  headers: string[];
  /** Headers read by a screen reader only, over a column of controls. */
  hidden?: readonly string[];
  /** The one quiet line an empty section shows in place of its description and table. */
  empty: string | undefined;
  children: ReactNode;
}) {
  if (empty !== undefined) return <EmptySection title={title} line={empty} />;
  return (
    <TableContainer title={title} description={description}>
      <Table size="md" useZebraStyles={false} aria-label={title}>
        <TableHead>
          <TableRow>
            {headers.map((header) => (
              hidden.includes(header) ? (
                <TableHeader key={header}>
                  <span className="admin-hidden-header">
                    <span className="cds--visually-hidden">{header}</span>
                  </span>
                </TableHeader>
              ) : (
                <TableHeader key={header}>{header}</TableHeader>
              )
            ))}
          </TableRow>
        </TableHead>
        <TableBody>{children}</TableBody>
      </Table>
    </TableContainer>
  );
}

/** What the page's sections read beside the listing. */
interface Shared {
  apps: readonly AuthorizationAppView[];
  state: CellState;
  viewer: string | undefined;
  confirm: string | undefined;
  /** The `change` query a row's confirmation names (`changesConfirm`). */
  changes: readonly string[] | undefined;
  back: AuthorizationReturn;
  /** The path a "Keep" returns to: this page or the person's. */
  here: string;
  /** Whether the identity provider proves a fresh login after a cut-off (`IDN-10a`). */
  freshLogin: boolean;
  /** The pending invites, so a cell names one held for its person's address. */
  invited: readonly AuthorizationInviteView[];
}

/** The form field a cell's role posts in: one per app, so one form carries a person's whole row. */
export function cellRoleField(app: string): string {
  return `${CELL_ROLE_FIELD}${app}`;
}

/** The form field a cell's revision posts in. */
export function cellRevisionField(app: string): string {
  return `${CELL_REVISION_FIELD}${app}`;
}

/** The role a cell's control shows for a person: the one they hold there, or "" for no access. */
export function heldRole(person: Pick<AuthorizationPersonView, "roles">, app: string): string {
  return person.roles.find((role) => role.app === app)?.role ?? "";
}

/** One change a row asks for, as the `change` query names it: `<app>:<role>`, the role "" for no access. */
export interface CellChange {
  app: string;
  role: string;
}

export function changeParam(change: CellChange): string {
  return `${change.app}:${change.role}`;
}

/**
 * The row changes a confirmation names, read from the `change` query: only
 * an app the page lists, a role of that app or "" for no access, and a value
 * other than the one the person holds, once per app.
 */
function confirmedChanges(
  raw: readonly string[] | undefined,
  apps: readonly AuthorizationAppView[],
  person: AuthorizationPersonView,
): CellChange[] {
  const changes: CellChange[] = [];
  for (const value of raw ?? []) {
    const at = value.indexOf(":");
    if (at < 0) continue;
    const app = appOf(apps, value.slice(0, at));
    const role = value.slice(at + 1);
    if (app === undefined || changes.some((change) => change.app === app.name)) continue;
    if (role !== "" && !app.roles.some((candidate) => candidate.name === role)) continue;
    if (role === heldRole(person, app.name)) continue;
    changes.push({ app: app.name, role });
  }
  return apps.flatMap((app) => changes.filter((change) => change.app === app.name));
}

/**
 * The words every cell control in a table is sized to, so no role is cut
 * short and every app column takes the same width: "No access", every app's
 * role labels, the apps' own labels, which head the columns, and any other
 * words a cell of the table shows.
 */
function cellSizes(apps: readonly AuthorizationAppView[], also: readonly string[] = []): string[] {
  return [...new Set(["No access", ...apps.flatMap((app) => [app.label, ...app.roles.map((role) => role.label)]), ...also])];
}

/** What a cell with no role shows for a pending invite: the role it gives at sign-in or on Save. */
function invitedWords(apps: readonly AuthorizationAppView[], invite: AuthorizationInviteView): string {
  return `Invited as ${roleLabelOf(apps, invite.app, invite.role)}`;
}

/** The invite pending for a person's address to an app, matched as the kernel stores addresses. */
function heldInvite(
  invited: readonly AuthorizationInviteView[],
  person: AuthorizationPersonView,
  app: string,
): AuthorizationInviteView | undefined {
  const email = person.email.trim().toLowerCase();
  return invited.find((invite) => invite.email === email && invite.app === app);
}

/** The cell's width: every size, laid in the cell's one grid area, invisible and without height. */
function Sizer({ sizes }: { sizes: readonly string[] }) {
  return (
    <span className="admin-cell__sizer" aria-hidden="true">
      {sizes.map((size) => (
        <span key={size}>{size}</span>
      ))}
    </span>
  );
}

/**
 * A cell's one control: "No access", then the app's roles by their declared
 * labels, showing what the person holds. It posts through its row's form
 * (`form`) and only when that row's Save is pressed: choosing applies nothing.
 */
function CellSelect({
  id,
  form,
  label,
  app,
  selected,
  automatic,
  none,
  sizes,
}: {
  id: string;
  form: string;
  label: string;
  app: AuthorizationAppView;
  selected: string;
  /** The role held was granted by an automatic grant (`AUTHZ-14`), not by an administrator. */
  automatic: boolean;
  /** What holding no role reads as: "No access", or the invite pending for the person. */
  none: string;
  sizes: readonly string[];
}) {
  return (
    <div className="admin-cell">
      <Select id={id} name={cellRoleField(app.name)} form={form} size="sm" labelText={label} hideLabel inline defaultValue={selected}>
        <SelectItem value="" text={none} />
        {app.roles.map((role) => (
          <SelectItem key={role.name} value={role.name} text={role.label} />
        ))}
      </Select>
      {automatic ? (
        <Tag type="cool-gray" size="sm" className="admin-cell__tag">
          Automatic
        </Tag>
      ) : null}
      <Sizer sizes={sizes} />
    </div>
  );
}

/**
 * A cell the page offers no change in: the role's label where the select
 * would show it, focusable, with why it cannot change described on hover and
 * focus alike (`aria-describedby`).
 */
function ReadOnlyCell({ id, text, reason, sizes }: { id: string; text: string; reason: string; sizes: readonly string[] }) {
  return (
    <div className="admin-cell">
      <span id={id} className="admin-cell__value admin-cell__value--locked" tabIndex={0} aria-describedby={`${id}-why`}>
        {text}
        <span id={`${id}-why`} role="tooltip" className="admin-cell__why">
          {reason}
        </span>
      </span>
      <Sizer sizes={sizes} />
    </div>
  );
}

/** Why a kernel administrator's cells hold no control: their role is an operator's or `grant_role`'s. */
function lockedReason(person: AuthorizationPersonView, viewer: string | undefined): string {
  return person.subject === viewer
    ? "You can't change your own access here: you are a kernel administrator."
    : "A kernel administrator's access is not changed here.";
}

/** One person's cell on one app: their role's select, or its label where the page offers no change. */
function Cell({
  person,
  app,
  shared,
  form,
  sizes,
}: {
  person: AuthorizationPersonView;
  app: AuthorizationAppView;
  shared: Shared;
  form: string;
  sizes: readonly string[];
}) {
  const id = `cell-${shared.back}-${person.subject}-${app.name}`;
  // Only while the person holds no role here: with one held, the empty choice removes it, which is "No access".
  const invite = heldRole(person, app.name) === "" ? heldInvite(shared.invited, person, app.name) : undefined;
  const none = invite === undefined ? "No access" : invitedWords(shared.apps, invite);
  if (person.kernel_admin) {
    const held = person.roles.filter((role) => role.app === app.name);
    const words = held.length === 0 ? none : held.map((role) => roleLabelOf(shared.apps, role.app, role.role)).join(", ");
    return <ReadOnlyCell id={id} text={words} reason={lockedReason(person, shared.viewer)} sizes={sizes} />;
  }
  return (
    <CellSelect
      id={id}
      form={form}
      label={`Role for ${nameOf(person)} in ${app.label}`}
      app={app}
      selected={heldRole(person, app.name)}
      automatic={person.roles.some((role) => role.app === app.name && isAutomaticGranter(role.granted_by))}
      none={none}
      sizes={sizes}
    />
  );
}

/**
 * A row's form, in the row's last cell: its person, every editable cell's
 * revision, and one Save and Cancel for the row. The cells' selects post
 * through it (`form`), so Save sends every cell of the row at once and the
 * route applies those that changed. Save and Cancel show only while a select
 * differs from what it was loaded with (`admin.scss`, `:has()`, no script);
 * without `:has()` they always show. Cancel is the form's reset, which puts
 * every select back.
 */
function RowChanges({
  id,
  person,
  apps,
  shared,
}: {
  id: string;
  person: AuthorizationPersonView;
  apps: readonly AuthorizationAppView[];
  shared: Shared;
}) {
  if (person.kernel_admin) return null;
  const name = nameOf(person);
  return (
    <form id={id} method="post" action={AUTHORIZATION_ACTIONS.set} className="admin-row-changes">
      <Hidden name="subject" value={person.subject} />
      <Hidden name="return" value={shared.back} />
      {apps.map((app) => (
        <Hidden key={app.name} name={cellRevisionField(app.name)} value={cellRevision(shared.state, person.subject, app.name)} />
      ))}
      <RowButtons name={name} apps={apps} />
    </form>
  );
}

/** A row's Save and Cancel; `form` names the row's form when they sit outside it. */
function RowButtons({ name, apps, form }: { name: string; apps: readonly AuthorizationAppView[]; form?: string }) {
  const owner = form === undefined ? {} : { form };
  return (
    <>
      <Button
        kind="primary"
        size="sm"
        type="submit"
        aria-label={`Save ${name}'s access${apps.length === 1 ? ` to ${apps[0]?.label ?? ""}` : ""}`}
        {...owner}
      >
        Save
      </Button>
      <Button kind="ghost" size="sm" type="reset" aria-label={`Cancel ${name}'s changes`} {...owner}>
        Cancel
      </Button>
    </>
  );
}

/**
 * Below `md` the row's Save and Cancel sit under the person, posting through
 * the row's form by its id, so the person and their roles fit a phone; the
 * form and its own buttons stay in the row's last cell, which gives way.
 */
function RowChangesUnder({ form, person, apps }: { form: string; person: AuthorizationPersonView; apps: readonly AuthorizationAppView[] }) {
  if (person.kernel_admin) return null;
  return (
    <div className="admin-row-changes admin-row-changes--under admin-narrow-only">
      <RowButtons name={nameOf(person)} apps={apps} form={form} />
    </div>
  );
}

/** A list in words: "Notes", "Notes and Calendar", "Notes, Calendar and Files". */
function wordsList(words: readonly string[]): string {
  return words.length <= 1 ? (words[0] ?? "") : `${words.slice(0, -1).join(", ")} and ${words[words.length - 1] ?? ""}`;
}

/**
 * A row's Save that removes access asks first, without a script: the page
 * holds the confirmation under the row, naming every change, and its form
 * posts those changes again, confirmed, at the cells' current revisions.
 */
function RowConfirm({
  person,
  shared,
  changes,
  colSpan,
}: {
  person: AuthorizationPersonView;
  shared: Shared;
  changes: readonly CellChange[];
  colSpan: number;
}) {
  const name = nameOf(person);
  const removed = changes.filter((change) => change.role === "").map((change) => appLabelOf(shared.apps, change.app));
  const others = changes
    .filter((change) => change.role !== "")
    .map((change) => `${appLabelOf(shared.apps, change.app)} to ${roleLabelOf(shared.apps, change.app, change.role)}`);
  const lose = removed.length === 1 ? (removed[0] ?? "") : "them";
  const fields: Record<string, string> = { subject: person.subject, return: shared.back, confirmed: "1" };
  for (const change of changes) {
    fields[cellRoleField(change.app)] = change.role;
    fields[cellRevisionField(change.app)] = cellRevision(shared.state, person.subject, change.app);
  }
  return (
    <TableRow>
      <TableCell colSpan={colSpan}>
        <div className="admin-confirm" role="group" aria-label={`Confirm removing ${name} from ${wordsList(removed)}`}>
          <p className="cds--type-body-compact-01">
            {`Remove ${name}'s ${wordsList(removed)} access? They lose ${lose} within 15 minutes; their data stays.`}
            {others.length === 0 ? null : ` Saving also sets ${wordsList(others)}.`}
          </p>
          <div className="admin-actions">
            <ActionForm
              action="set"
              fields={fields}
              label="Remove access"
              kind="danger"
              ariaLabel={`Remove access for ${name} (${wordsList(removed)})`}
            />
            <Button kind="ghost" size="sm" href={shared.here}>
              Keep
            </Button>
          </div>
        </div>
      </TableCell>
    </TableRow>
  );
}

function AdminTag() {
  return (
    <>
      {" "}
      <Tag type="blue" size="sm">
        Kernel admin
      </Tag>
    </>
  );
}

/** A person's name, then "You" and "Kernel admin" on the same line, then their address. */
function PersonName({ person, viewer, href }: { person: AuthorizationPersonView; viewer: string | undefined; href: string }) {
  return (
    <div className="admin-person">
      <span className="admin-person__name">
        <Link href={href}>{nameOf(person)}</Link>
        {person.subject === viewer ? (
          <Tag type="gray" size="sm">
            You
          </Tag>
        ) : null}
        {person.kernel_admin ? (
          <Tag type="blue" size="sm">
            Kernel admin
          </Tag>
        ) : null}
      </span>
      {person.display_name === undefined ? null : <span className="admin-person__detail">{person.email}</span>}
    </div>
  );
}

function Matrix({ listing, shared, q }: { listing: AuthorizationView; shared: Shared; q: string | undefined }) {
  const invitedOnly = listing.invited.filter(
    (invite) => !listing.people.some((person) => person.email.trim().toLowerCase() === invite.email),
  );
  const addresses = [...new Set(invitedOnly.map((invite) => invite.email))];
  const rows = listing.people.length + addresses.length;
  const sizes = cellSizes(
    listing.apps,
    listing.invited.map((invite) => invitedWords(listing.apps, invite)),
  );
  return (
    <TableContainer
      className="admin-matrix"
      title="People and apps"
      description="One row per person, one column per app. A row's changes apply when you save them."
    >
      <div className="admin-table-tools">
        <form method="get" action={AUTHORIZATION_PAGE_PATH} className="admin-actions admin-actions--fields" role="search">
          <TextInput
            id="authorization-q"
            name="q"
            size="sm"
            labelText="Find a person"
            placeholder="Name or address"
            {...(q === undefined ? {} : { defaultValue: q })}
          />
          <Button kind="tertiary" size="sm" type="submit">
            Find
          </Button>
          {q === undefined ? null : (
            <Button kind="ghost" size="sm" href={AUTHORIZATION_PAGE_PATH}>
              Show everyone
            </Button>
          )}
        </form>
        {rows === 0 ? (
          <p className="admin-section__description">
            {q === undefined
              ? "No people yet: invite someone above, and everyone who signs in appears here."
              : "No one matches that search: search by another name or address."}
          </p>
        ) : null}
      </div>
      {rows === 0 ? null : (
        <Table size="md" useZebraStyles={false} aria-label="People and apps">
          <TableHead>
            <TableRow>
              <TableHeader>Person</TableHeader>
              {listing.apps.map((app) => (
                <TableHeader key={app.name}>{app.label}</TableHeader>
              ))}
              <TableHeader className="admin-wide-only">
                <span className="admin-hidden-header">
                  <span className="cds--visually-hidden">Save changes</span>
                </span>
              </TableHeader>
            </TableRow>
          </TableHead>
          <TableBody>
            {listing.people.flatMap((person) => {
              const form = `row-${shared.back}-${person.subject}`;
              const changes = shared.confirm === changesConfirm(person.subject) ? confirmedChanges(shared.changes, listing.apps, person) : [];
              const row = (
                <TableRow key={person.subject} className="admin-row">
                  <TableCell>
                    <PersonName person={person} viewer={shared.viewer} href={personPath(person.subject)} />
                    <RowChangesUnder form={form} person={person} apps={listing.apps} />
                  </TableCell>
                  {listing.apps.map((app) => (
                    <TableCell key={app.name}>
                      <Cell person={person} app={app} shared={shared} form={form} sizes={sizes} />
                    </TableCell>
                  ))}
                  <TableCell className="admin-wide-only">
                    <RowChanges id={form} person={person} apps={listing.apps} shared={shared} />
                  </TableCell>
                </TableRow>
              );
              return person.kernel_admin || !changes.some((change) => change.role === "")
                ? [row]
                : [row, <RowConfirm key={`${person.subject}:confirm`} person={person} shared={shared} changes={changes} colSpan={listing.apps.length + 2} />];
            })}
            {addresses.map((address) => {
              // The name an invite to this address kept from the people directory, if any did.
              const named = invitedOnly.find((row) => row.email === address && row.display_name !== undefined)?.display_name;
              return (
                <TableRow key={`invite:${address}`} className="admin-row">
                  <TableCell>
                    <div className="admin-person">
                      <span className="admin-person__name">
                        {named ?? address}
                        <Tag type="gray" size="sm">
                          Not signed in yet
                        </Tag>
                      </span>
                      {named === undefined ? null : <span className="admin-person__detail">{address}</span>}
                    </div>
                  </TableCell>
                  {listing.apps.map((app) => {
                    const invite = invitedOnly.find((row) => row.email === address && row.app === app.name);
                    return (
                      <TableCell key={app.name}>
                        <div className="admin-cell">
                          <span className="admin-cell__value">
                            {invite === undefined ? "No access" : invitedWords(listing.apps, invite)}
                          </span>
                          <Sizer sizes={sizes} />
                        </div>
                      </TableCell>
                    );
                  })}
                  <TableCell className="admin-wide-only" />
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      )}
    </TableContainer>
  );
}

function InviteForm({
  apps,
  emailDomain,
  notice,
  inviteEmail,
  inviteName,
  peopleDirectory,
}: {
  apps: readonly AuthorizationAppView[];
  emailDomain: string;
  notice: AuthorizationNotice | undefined;
  inviteEmail: string | undefined;
  inviteName: string | undefined;
  peopleDirectory: boolean;
}) {
  const invalid = notice?.kind === "invalidEmail" ? notice.message : undefined;
  return (
    <SectionTile title="Invite someone">
      <form method="post" action={AUTHORIZATION_ACTIONS.invite}>
        <Stack gap={3}>
          {/* The address, the role and Invite on one line from `lg` up, one under another below it. */}
          <div className="admin-invite">
            <TextInput
              id="invite-email"
              name="email"
              size="md"
              autoComplete="off"
              labelText="Invite by email"
              placeholder={`name@${emailDomain}`}
              required
              {...(peopleDirectory
                ? {
                    // A name is typed here too, so the field takes any text; the invite still holds an address.
                    type: "text",
                    list: "invite-people",
                    "data-directory-src": DIRECTORY_SEARCH_PATH,
                  }
                : { type: "email" })}
              {...(inviteEmail === undefined ? {} : { defaultValue: inviteEmail })}
              {...(invalid === undefined ? { "aria-describedby": "invite-help" } : { invalid: true, invalidText: invalid })}
            />
            <Select id="invite-role" name="role" size="md" labelText="App · role">
              {apps.flatMap((app) =>
                app.roles.map((role) => <SelectItem key={role.name} value={role.name} text={`${app.label} · ${role.label}`} />),
              )}
            </Select>
            <div>
              <Button kind="primary" size="md" type="submit">
                Invite
              </Button>
            </div>
          </div>
          {peopleDirectory ? (
            <>
              {/* Filled by the directory script: one option per person, "Name, address". */}
              <datalist id="invite-people" />
              <input type="hidden" name="display_name" defaultValue={inviteName ?? ""} />
              <script src={DIRECTORY_SCRIPT_PATH} defer />
            </>
          ) : null}
          <p id="invite-help" className="admin-section__description">
            {`They get the role the first time they sign in, or now if they have signed in before. Only @${emailDomain} addresses can be invited.`}
          </p>
        </Stack>
      </form>
    </SectionTile>
  );
}

function WaitingTable({ waiting, shared }: { waiting: readonly AuthorizationWaitingView[]; shared: Shared }) {
  return (
    <SectionTable
      title="Signed in without access"
      description="People who signed in to an app they hold no role in. They are listed until you grant or dismiss them."
      headers={["Person", "App", "Signed in", "Actions"]}
      empty={
        waiting.length === 0
          ? "No one is waiting: someone who signs in to an app they hold no role in appears here, to grant a role."
          : undefined
      }
    >
      {waiting.map((row) => {
        const appLabel = appLabelOf(shared.apps, row.app);
        return (
          <TableRow key={`${row.subject}:${row.app}`}>
            <TableCell>
              <Person row={row} />
            </TableCell>
            <TableCell>{appLabel}</TableCell>
            <TableCell>
              <When at={row.signed_in_at} />
            </TableCell>
            <TableCell>
              <div className="admin-actions">
                <GrantForm
                  apps={shared.apps}
                  state={shared.state}
                  subject={row.subject}
                  app={row.app}
                  name={nameOf(row)}
                  label="Grant"
                  back={shared.back}
                />
                <ActionForm
                  action="dismiss"
                  fields={{
                    subject: row.subject,
                    app: row.app,
                    revision: cellRevision(shared.state, row.subject, row.app),
                    return: shared.back,
                  }}
                  label="Dismiss"
                  kind="ghost"
                  ariaLabel={`Dismiss ${nameOf(row)}'s sign-in to ${appLabel}`}
                />
              </div>
            </TableCell>
          </TableRow>
        );
      })}
    </SectionTable>
  );
}

function RemovedTable({ removed, shared }: { removed: readonly AuthorizationRemovedView[]; shared: Shared }) {
  return (
    <SectionTable
      title="Removed"
      description="People whose last role in an app was removed."
      headers={["Person", "App", "Removed", "Actions"]}
      empty={
        removed.length === 0
          ? "No one removed: someone appears here when you remove their last role in an app."
          : undefined
      }
    >
      {removed.map((row) => (
        <TableRow key={`${row.subject}:${row.app}`}>
          <TableCell>
            <Person row={row} />
          </TableCell>
          <TableCell>{appLabelOf(shared.apps, row.app)}</TableCell>
          <TableCell>
            <When at={row.removed_at} by={actorOf(row.removed_by, row.removed_by_label)} />
          </TableCell>
          <TableCell>
            <GrantForm
              apps={shared.apps}
              state={shared.state}
              subject={row.subject}
              app={row.app}
              name={nameOf(row)}
              label="Grant again"
              back={shared.back}
            />
          </TableCell>
        </TableRow>
      ))}
    </SectionTable>
  );
}

function InvitedTable({
  invited,
  shared,
  subject,
}: {
  invited: readonly AuthorizationInviteView[];
  shared: Shared;
  /** The person's page this table is on, so a cancel returns there. */
  subject?: string | undefined;
}) {
  return (
    <SectionTable
      title="Invited"
      description="People who get a role the first time they sign in."
      headers={["Person", "App · role", "Invited", "Actions"]}
      empty={
        invited.length === 0 ? "No open invites: an invite stays here until its person signs in." : undefined
      }
    >
      {invited.map((row) => (
        <TableRow key={`${row.email}:${row.app}`}>
          <TableCell>
            <span className="admin-person__name">{row.display_name ?? row.email}</span>
            {row.display_name === undefined ? null : <span className="admin-person__detail">{row.email}</span>}
          </TableCell>
          <TableCell>{`${appLabelOf(shared.apps, row.app)} · ${roleLabelOf(shared.apps, row.app, row.role)}`}</TableCell>
          <TableCell>
            <When at={row.invited_at} by={actorOf(row.invited_by, row.invited_by_label)} />
          </TableCell>
          <TableCell>
            <ActionForm
              action="cancel"
              fields={{
                email: row.email,
                app: row.app,
                revision: row.invited_at,
                return: shared.back,
                ...(subject === undefined ? {} : { subject }),
              }}
              label="Cancel invite"
              kind="ghost"
              ariaLabel={`Cancel invite for ${row.email} (${appLabelOf(shared.apps, row.app)})`}
            />
          </TableCell>
        </TableRow>
      ))}
    </SectionTable>
  );
}

function AppsAndRoles({ apps }: { apps: readonly AuthorizationAppView[] }) {
  return (
    <SectionTable
      title="Apps and roles"
      description="Each app's roles, and what each lets a person do."
      headers={["App", "Role", "Lets a person"]}
      empty={apps.length === 0 ? "No apps: an app appears here once the kernel's composition defines it." : undefined}
    >
      {apps.flatMap((app) =>
        app.roles.map((role) => (
          <TableRow key={role.name}>
            <TableCell>{app.label}</TableCell>
            <TableCell>{role.label}</TableCell>
            <TableCell>{roleWords(role)}</TableCell>
          </TableRow>
        )),
      )}
    </SectionTable>
  );
}

/** A screen's state. */
function ScreenStatus({ screen }: { screen: ScreenView }) {
  if (screen.revoked_at !== null) {
    return (
      <div className="admin-person">
        <Tag type="red" size="sm">
          Revoked
        </Tag>
        <span className="admin-person__detail">
          <time dateTime={screen.revoked_at}>{formatInstant(screen.revoked_at)}</time>
        </span>
      </div>
    );
  }
  if (screen.suspended_at !== null) {
    return (
      <div className="admin-person">
        <Tag type="warm-gray" size="sm">
          Suspended
        </Tag>
        <span className="admin-person__detail">
          <time dateTime={screen.suspended_at}>{formatInstant(screen.suspended_at)}</time>
        </span>
      </div>
    );
  }
  return (
    <Tag type="green" size="sm">
      Active
    </Tag>
  );
}

/** One screen's roles: each held one with Remove (asking first), and a grant of one it lacks. */
function ScreenRoles({ screen, apps, confirmScreen }: { screen: ScreenView; apps: readonly AuthorizationAppView[]; confirmScreen: string | undefined }) {
  if (screen.revoked_at !== null) return <span className="admin-person__detail">No roles</span>;
  const app = appOf(apps, screen.app);
  const revision = screenRevision(screen.roles);
  const missing = (app?.roles ?? []).filter((role) => !screen.roles.includes(role.name));
  return (
    <Stack gap={3}>
      {screen.roles.map((role) => {
        const words = roleLabelOf(apps, screen.app, role);
        if (confirmScreen === `${screen.display_id}:${role}`) {
          return (
            <div key={role} className="admin-confirm" role="group" aria-label={`Confirm removing the role from ${screen.name}`}>
              <p className="cds--type-body-compact-01">
                {`Remove ${words} from “${screen.name}”? It loses that role's read scopes within five minutes; the roles it keeps still apply.`}
              </p>
              <div className="admin-actions">
                <ActionForm
                  action="removeScreen"
                  fields={{ display_id: screen.display_id, role, revision }}
                  label="Remove role"
                  kind="danger"
                  ariaLabel={`Remove role ${words} from ${screen.name}`}
                />
                <Button kind="ghost" size="sm" href={AUTHORIZATION_PAGE_PATH}>
                  Keep it
                </Button>
              </div>
            </div>
          );
        }
        return (
          <div key={role} className="admin-actions">
            <Tag type="green" size="sm">
              {words}
            </Tag>
            <form method="get" action={AUTHORIZATION_PAGE_PATH} className="admin-actions__form">
              <Hidden name="confirm_screen" value={`${screen.display_id}:${role}`} />
              <Button kind="ghost" size="sm" type="submit" aria-label={`Remove ${words} from ${screen.name}…`}>
                Remove
              </Button>
            </form>
          </div>
        );
      })}
      {missing.length === 0 ? null : (
        <ActionForm
          action="grantScreen"
          fields={{ display_id: screen.display_id, revision }}
          label="Grant"
          kind="primary"
          ariaLabel={`Grant ${screen.name} ${missing.length === 1 ? missing[0]!.label : "a role"}`}
        >
          {missing.length > 1 ? (
            <RoleSelect id={`screen-${screen.display_id}`} name="role" label={`Role for ${screen.name}`} roles={missing} />
          ) : (
            <Hidden name="role" value={missing[0]!.name} />
          )}
        </ActionForm>
      )}
    </Stack>
  );
}

/**
 * The enrolled displays of the apps Authorization manages, each marked as a
 * screen, with the app roles it holds and a grant of one it lacks, over
 * `grant_display_role` and `revoke_display_role` (`IDN-11` for displays).
 */
function ScreensTable({
  screens,
  apps,
  confirmScreen,
  correlationId,
}: {
  screens: readonly ScreenView[] | undefined;
  apps: readonly AuthorizationAppView[];
  confirmScreen: string | undefined;
  correlationId: string;
}) {
  const title = "Screens";
  if (screens === undefined) {
    return (
      <SectionTile title={title}>
        <ScreenState
          state={{
            kind: "error",
            correlationId,
            detail: "The screens could not be read just now, so none can be granted a role from here. Reload the page.",
          }}
        />
      </SectionTile>
    );
  }
  return (
    <SectionTable
      title={title}
      description="Enrolled displays, marked as screens. A screen holds only the read scopes its roles give it and never writes."
      headers={["Screen", "App", "State", "Roles"]}
      empty={
        screens.length === 0
          ? "No screens: enroll one on the Displays page, then grant it a role here."
          : undefined
      }
    >
      {screens.map((screen) => (
        <TableRow key={screen.display_id} data-display-id={screen.display_id}>
          <TableCell>
            <span className="admin-person__name">
              {screen.name}{" "}
              <Tag type="purple" size="sm">
                Screen
              </Tag>
            </span>
          </TableCell>
          <TableCell>{appLabelOf(apps, screen.app)}</TableCell>
          <TableCell>
            <ScreenStatus screen={screen} />
          </TableCell>
          <TableCell data-screen-role={screen.display_id}>
            <ScreenRoles screen={screen} apps={apps} confirmScreen={confirmScreen} />
          </TableCell>
        </TableRow>
      ))}
    </SectionTable>
  );
}

export interface AuthorizationPageInput {
  /** This request's correlation id (`ERR-02`), which an error state shows. */
  correlationId: string;
  /** Whether the identity provider proves a fresh login after a cut-off (`IDN-10a`); the sign-out words follow it. */
  freshLogin?: boolean | undefined;
  /** The sign-in domain an invite must be on, as `example.com`; absent, the page offers no invite. */
  emailDomain: string | undefined;
  /** The signed-in administrator, so their own row says so. */
  viewer?: string | undefined;
  /** The listing; absent when the read was attempted and failed, or not made. */
  listing?: AuthorizationView | undefined;
  /** The enrolled screens; absent when the read was attempted and failed. */
  screens?: readonly ScreenView[] | undefined;
  /**
   * The response read the lists, or tried to: its sections render, and a
   * failed screens read shows the section's own error state. Absent for a page
   * that made no list read, such as a signed-out refusal.
   */
  listsRead?: boolean | undefined;
  /**
   * False when the composition declares no displays (`list_displays` is not
   * in the registry): the screens read is not made and its section is left out.
   */
  screensServed?: boolean | undefined;
  notice?: AuthorizationNotice | undefined;
  /** The confirmation the page holds: a row's (`changesConfirm`), or a person's "Remove all access" or "Sign out everywhere". */
  confirm?: string | undefined;
  /** The changes a row's confirmation names, each `<app>:<role>` (`changeParam`). */
  changes?: readonly string[] | undefined;
  /** The screen role whose removal is being confirmed, `<display_id>:<role>`. */
  confirmScreen?: string | undefined;
  /** The address a refused invite carried, kept in the field. */
  inviteEmail?: string | undefined;
  /** The directory name a refused invite carried, kept in the form's hidden field. */
  inviteName?: string | undefined;
  /** A people directory is configured: the invite field suggests people as it is typed in. */
  peopleDirectory?: boolean | undefined;
  /** The search the matrix is narrowed by. */
  q?: string | undefined;
}

function Page({
  title,
  intro,
  notice,
  correlationId,
  freshLogin,
  sections,
}: {
  title: ReactNode;
  intro: string;
  notice: AuthorizationNotice | undefined;
  correlationId: string;
  freshLogin: boolean;
  sections: { key: string; node: ReactNode }[];
}) {
  return (
    /* Each section is its own full-span column, so a wide table scrolls inside its container on a phone. */
    <Grid className="cds--css-grid--with-row-gap">
      <Column sm={4} md={8} lg={16}>
        <Stack gap={5}>
          {title}
          <p className="cds--type-body-01">{intro}</p>
          {notice === undefined ? null : noticeOf(notice, correlationId, freshLogin)}
        </Stack>
      </Column>
      {sections.map((section) => (
        <Column key={section.key} sm={4} md={8} lg={16}>
          {section.node}
        </Column>
      ))}
    </Grid>
  );
}

/** The page as one HTML document, inside the admin shell. */
export function authorizationPage(input: AuthorizationPageInput, nav?: readonly AdminNavItem[]): string {
  const { listing } = input;
  const sections: { key: string; node: ReactNode }[] = [];
  if (listing !== undefined) {
    const shared: Shared = {
      apps: listing.apps,
      state: listing,
      viewer: input.viewer,
      confirm: input.confirm,
      changes: input.changes,
      back: "page",
      here: AUTHORIZATION_PAGE_PATH,
      freshLogin: input.freshLogin === true,
      invited: listing.invited,
    };
    if (input.emailDomain !== undefined && listing.apps.length > 0) {
      sections.push({
        key: "invite",
        node: (
          <InviteForm
            apps={listing.apps}
            emailDomain={input.emailDomain}
            notice={input.notice}
            inviteEmail={input.inviteEmail}
            inviteName={input.inviteName}
            peopleDirectory={input.peopleDirectory === true}
          />
        ),
      });
    }
    sections.push({ key: "waiting", node: <WaitingTable waiting={listing.waiting} shared={shared} /> });
    sections.push({ key: "matrix", node: <Matrix listing={listing} shared={shared} q={input.q} /> });
    sections.push({ key: "invited", node: <InvitedTable invited={listing.invited} shared={shared} /> });
    sections.push({ key: "removed", node: <RemovedTable removed={listing.removed} shared={shared} /> });
    sections.push({ key: "apps", node: <AppsAndRoles apps={listing.apps} /> });
  }
  // A list section renders once its read was made, so its error state never
  // stands in for a read the response did not try.
  if (input.listsRead === true && input.screensServed !== false && listing !== undefined) {
    sections.push({
      key: "screens",
      node: <ScreensTable screens={input.screens} apps={listing.apps} confirmScreen={input.confirmScreen} correlationId={input.correlationId} />,
    });
  }
  if (listing !== undefined) {
    sections.push({
      key: "note",
      node: (
        <p className="cds--type-helper-text-01">
          Kernel administrators are not managed here. The first one is made by an operator command; this page grants and removes app roles only.
        </p>
      ),
    });
  }
  return adminDocument({
    nav,
    title: "Authorization",
    active: "authorization",
    waiting: listing?.waiting.length,
    children: (
      <Page
        title={<Heading className="cds--type-heading-04">Authorization</Heading>}
        intro="Who can use each app, in which role, and the screens that read them. Nobody gets in on their own: you invite them, or grant someone who already signed in. Times are UTC."
        notice={input.notice}
        correlationId={input.correlationId}
        freshLogin={input.freshLogin === true}
        sections={sections}
      />
    ),
  });
}

export interface PersonPageInput {
  correlationId: string;
  /** Whether the identity provider proves a fresh login after a cut-off (`IDN-10a`); the sign-out words follow it. */
  freshLogin?: boolean | undefined;
  viewer?: string | undefined;
  /** The person's slice; absent when the read was refused or failed. */
  person?: PersonAuthorizationView | undefined;
  /** Their recent audited acts, as the feed shows them; absent when that read failed. */
  activity?: FeedRowDisplay[] | undefined;
  notice?: AuthorizationNotice | undefined;
  confirm?: string | undefined;
  /** The changes a row's confirmation names, each `<app>:<role>` (`changeParam`). */
  changes?: readonly string[] | undefined;
}

/** A person's page as one HTML document, inside the admin shell. */
export function personAuthorizationPage(input: PersonPageInput, nav?: readonly AdminNavItem[]): string {
  const view = input.person;
  const sections: { key: string; node: ReactNode }[] = [];
  if (view !== undefined) {
    const person = view.person;
    const sizes = cellSizes(
      view.apps,
      view.invited.map((invite) => invitedWords(view.apps, invite)),
    );
    const shared: Shared = {
      apps: view.apps,
      state: { people: [person], waiting: view.waiting, removed: view.removed },
      viewer: input.viewer,
      confirm: input.confirm,
      changes: input.changes,
      back: "person",
      here: personPath(person.subject),
      freshLogin: input.freshLogin === true,
      invited: view.invited,
    };
    sections.push({
      key: "apps",
      node: (
        <SectionTable
          title="Apps"
          description="Their role in each app."
          headers={["App", "Role", "Save changes"]}
          hidden={["Save changes"]}
          empty={view.apps.length === 0 ? "No apps: an app appears here once the kernel's composition defines it." : undefined}
        >
          {view.apps.flatMap((app) => {
            const form = `row-${shared.back}-${person.subject}-${app.name}`;
            const changes = (shared.confirm === changesConfirm(person.subject) ? confirmedChanges(shared.changes, view.apps, person) : []).filter(
              (change) => change.app === app.name,
            );
            const row = (
              <TableRow key={app.name} className="admin-row">
                <TableCell>{app.label}</TableCell>
                <TableCell>
                  <Cell person={person} app={app} shared={shared} form={form} sizes={sizes} />
                </TableCell>
                <TableCell>
                  <RowChanges id={form} person={person} apps={[app]} shared={shared} />
                </TableCell>
              </TableRow>
            );
            return person.kernel_admin || !changes.some((change) => change.role === "")
              ? [row]
              : [row, <RowConfirm key={`${app.name}:confirm`} person={person} shared={shared} changes={changes} colSpan={3} />];
          })}
        </SectionTable>
      ),
    });
    sections.push({ key: "waiting", node: <WaitingTable waiting={view.waiting} shared={shared} /> });
    sections.push({ key: "invited", node: <InvitedTable invited={view.invited} shared={shared} subject={person.subject} /> });
    sections.push({ key: "removed", node: <RemovedTable removed={view.removed} shared={shared} /> });
    sections.push({ key: "end-sessions", node: <EndSessions view={view} shared={shared} /> });
    if (!person.kernel_admin) sections.push({ key: "remove-all", node: <RemoveAll view={view} shared={shared} /> });
    sections.push({
      key: "sign-ins",
      node: (
        <SectionTable
          title="Recent sign-ins"
          description="Their newest sign-ins to each app."
          headers={["App", "Signed in"]}
          empty={view.sign_ins.length === 0 ? "No sign-ins yet: one appears here when they sign in to an app." : undefined}
        >
          {view.sign_ins.map((row, index) => (
            <TableRow key={`${row.app}:${row.at}:${index}`}>
              <TableCell>{appLabelOf(view.apps, row.app)}</TableCell>
              <TableCell>
                <When at={row.at} />
              </TableCell>
            </TableRow>
          ))}
        </SectionTable>
      ),
    });
    sections.push({
      key: "activity",
      node: (
        input.activity !== undefined && input.activity.length === 0 ? (
          <EmptySection title="Recent activity" line="No audited acts: one appears here when they or someone acting on them is audited." />
        ) : (
          <SectionTile title="Recent activity">
            {input.activity === undefined ? (
              <ScreenState
                state={{ kind: "error", correlationId: input.correlationId, detail: "Their activity could not be read just now. Reload the page." }}
              />
            ) : (
              <FeedList rows={input.activity} label="Recent activity" />
            )}
          </SectionTile>
        )
      ),
    });
  }
  const name = view === undefined ? "A person" : nameOf(view.person);
  return adminDocument({
    nav,
    title: view === undefined ? "Person" : name,
    active: "authorization",
    children: (
      <Page
        title={
          <Stack gap={3}>
            <Link href={AUTHORIZATION_PAGE_PATH}>Authorization</Link>
            <Heading className="cds--type-heading-04">
              {name}
              {view?.person.kernel_admin === true ? <AdminTag /> : null}
            </Heading>
            {view === undefined || view.person.display_name === undefined ? null : (
              <span className="admin-person__detail">{view.person.email}</span>
            )}
          </Stack>
        }
        intro={
          view === undefined
            ? "One person's roles in every app."
            : `First signed in ${formatInstant(view.person.first_sign_in_at)}; last signed in ${formatInstant(view.person.last_sign_in_at)}. Times are UTC.`
        }
        notice={input.notice}
        correlationId={input.correlationId}
        freshLogin={input.freshLogin === true}
        sections={sections}
      />
    ),
  });
}
