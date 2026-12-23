/**
 * The displays page: every screen the kernel enrolled, an enrollment form for a
 * code a screen shows, and rename, suspend, resume and revoke in each screen's
 * row, inside the admin shell, server-rendered with zero client JavaScript.
 *
 * - It renders what `list_displays` returned and decides nothing: a screen's
 *   app, its state and its roles come from the kernel (`DSN-10`).
 * - Every act is a same-origin form POST (`displays-admin.ts`). Enrolling takes
 *   the one-time user code the screen shows and either a first name or the
 *   screen whose fresh code is being bound, so a resumed screen keeps its id,
 *   name and roles.
 * - Revoke asks first without a script: the button is a GET that renders the
 *   page with the confirmation inline in that screen's row, naming it, and
 *   holding the POST. Revoke is terminal, so it is the one act that asks;
 *   suspend and resume undo each other.
 * - A display reads by its name. Its id is shown only through
 *   `DiagnosticIdentifier`, the diagnostic form the audit log and the runbook
 *   carry (`DSN-07`). An error's correlation id shows through `ScreenState`
 *   (`DSN-09`).
 * - The page is rendered whole per request, so it has no loading state.
 *
 * SECURITY (`SEC-07`): every value is a React child or attribute, so React
 * escapes it; no `dangerouslySetInnerHTML`, inline `<style>` or `<script>`. The
 * user code is never echoed into the page (`SEC-05`).
 */

import {
  Button,
  Column,
  Grid,
  Heading,
  InlineNotification,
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
import { DiagnosticIdentifier, ScreenState } from "@yourfriendaaron/design-system";
import type { ReactNode } from "react";
import { EmptySection, SectionTile } from "./admin-section.js";
import { appLabel } from "./admin-labels.js";
import { ADMIN_DISPLAYS_PATH, adminDocument } from "./admin-shell.js";
import type { AdminNavItem } from "./admin-shell.js";
import { formatInstant } from "./spend-page.js";

/** The page's one path; the sign-in callback may return here. */
export const DISPLAYS_PAGE_PATH = ADMIN_DISPLAYS_PATH;

/** The change routes, one per action. */
export const DISPLAYS_PAGE_ACTIONS = {
  enroll: `${DISPLAYS_PAGE_PATH}/enroll`,
  rename: `${DISPLAYS_PAGE_PATH}/rename`,
  suspend: `${DISPLAYS_PAGE_PATH}/suspend`,
  resume: `${DISPLAYS_PAGE_PATH}/resume`,
  revoke: `${DISPLAYS_PAGE_PATH}/revoke`,
} as const;

export type DisplaysPageAction = keyof typeof DISPLAYS_PAGE_ACTIONS;

/** What a completed change says: one screen enrolled, renamed, suspended, resumed or revoked. */
export const DISPLAYS_PAGE_OUTCOMES = ["enroll", "rename", "suspend", "resume", "revoke"] as const;

export type DisplaysPageOutcome = (typeof DISPLAYS_PAGE_OUTCOMES)[number];

/** `list_displays`'s one item, as the page reads it. */
export interface DisplayView {
  display_id: string;
  name: string;
  app: string;
  created_at: string;
  /** `null` while the screen is active. */
  suspended_at: string | null;
  /** `null` while the screen is not revoked. */
  revoked_at: string | null;
  roles: string[];
}

/** What a request produced beside the list: a confirmation, or a refusal mapped from the error's `code` (`ERR-03`). */
export type DisplaysPageNotice =
  | { kind: "done"; outcome: DisplaysPageOutcome }
  | { kind: "denied" }
  | { kind: "signedOut" }
  | { kind: "unknownCode" }
  | { kind: "unknownDisplay" }
  | { kind: "suspendedDisplay" }
  | { kind: "missingName" }
  | { kind: "cannotRebind" }
  | { kind: "changed" }
  | { kind: "incomplete" }
  | { kind: "unreadable" }
  | { kind: "frozen" }
  | { kind: "overLimit"; retryAfterSeconds: number }
  | { kind: "error" };

export interface DisplaysPageInput {
  /** This request's correlation id (`ERR-02`), which an error state shows. */
  correlationId: string;
  /** Every display; absent when the read failed, which the page says. */
  displays?: readonly DisplayView[] | undefined;
  notice?: DisplaysPageNotice | undefined;
  /** The display whose revoke is being confirmed. */
  confirm?: string | undefined;
}

const DONE_COPY: Readonly<Record<DisplaysPageOutcome, string>> = {
  enroll: "Enrolled. The screen starts reading as soon as it picks up the enrollment, within five seconds.",
  rename: "Renamed. The screen shows its new name here.",
  suspend: "Suspended. The screen stops reading within five minutes, and its session has ended.",
  resume: "Resumed. The screen reads again once it shows a fresh code and you enroll that code for it.",
  revoke: "Revoked. The screen has stopped, and it is never resumed; getting it back means a new display.",
};

/** The longest display id shown whole; a longer one keeps both ends. */
const ID_FULL_LENGTH = 40;
const ID_EDGE = 16;

function noticeOf(notice: DisplaysPageNotice, correlationId: string): ReactNode {
  const error = (detail: string) => <ScreenState state={{ kind: "error", correlationId, detail }} />;
  switch (notice.kind) {
    case "done":
      return (
        <InlineNotification kind="success" lowContrast hideCloseButton title="Done" subtitle={DONE_COPY[notice.outcome]} />
      );
    case "denied":
      return (
        <ScreenState
          state={{
            kind: "denied",
            detail: "Displays are managed by kernel administrators. An administrator can enroll and change a display.",
          }}
        />
      );
    case "signedOut":
      return error("Sign in to continue: your session has ended. Sign in again, then retry.");
    case "unknownCode":
      return error(
        "Nothing was enrolled. That code is not one the kernel is waiting for. A code works for ten minutes and once only, so it may have expired or already been used; have the screen show a new code and enter that.",
      );
    case "unknownDisplay":
      return error("Nothing was changed. That display is not one the kernel holds any more. Review the list below.");
    case "suspendedDisplay":
      return error(
        "Nothing was enrolled. That screen is suspended. Resume it on this page, then enter its new code.",
      );
    case "missingName":
      return error("Nothing was enrolled. A new screen needs a name. Type a name, then enter the code again.");
    case "cannotRebind":
      return error(
        "Nothing was enrolled. That screen cannot take a new code: it is revoked or belongs to another app. Enroll it as a new screen instead.",
      );
    case "changed":
      return error(
        "Nothing was changed. That display changed since this page loaded. Review the list below and try again.",
      );
    case "incomplete":
      return error("The change was not made. The form was incomplete. Reload the page and try again.");
    case "unreadable":
      return error(
        "Nothing was changed. The kernel could not confirm the kill switch or your access just now, and a change to a display is refused until it can. Try again in a minute.",
      );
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

/** A display's state as its row says it, with the instant that made it so. */
function DisplayState({ display }: { display: DisplayView }) {
  if (display.revoked_at !== null) {
    return (
      <div className="admin-person">
        <Tag type="red" size="sm">
          Revoked
        </Tag>
        <span className="admin-person__detail">
          <time dateTime={display.revoked_at}>{formatInstant(display.revoked_at)}</time>
        </span>
      </div>
    );
  }
  if (display.suspended_at !== null) {
    return (
      <div className="admin-person">
        <Tag type="warm-gray" size="sm">
          Suspended
        </Tag>
        <span className="admin-person__detail">
          <time dateTime={display.suspended_at}>{formatInstant(display.suspended_at)}</time>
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

function EnrollForm({ displays }: { displays: readonly DisplayView[] }) {
  // A fresh code binds only a live screen; a suspended one binds after resume.
  const rebindable = displays.filter((display) => display.revoked_at === null && display.suspended_at === null);
  return (
    <SectionTile title="Enroll a screen">
      <form method="post" action={DISPLAYS_PAGE_ACTIONS.enroll}>
        <Stack gap={5}>
          <Select
            id="enroll-display"
            name="display_id"
            size="md"
            labelText="Screen"
            helperText="A new screen takes a name below. To keep a screen's name and roles, choose it here, then enter the fresh code it shows. A suspended screen cannot take a new code: resume it first."
            defaultValue=""
          >
            <SelectItem value="" text="A new screen" />
            {rebindable.map((display) => (
              <SelectItem key={display.display_id} value={display.display_id} text={`${display.name} (${appLabel(display.app)})`} />
            ))}
          </Select>
          <TextInput
            id="enroll-user-code"
            name="user_code"
            size="md"
            autoComplete="off"
            labelText="User code"
            helperText="The eight characters the screen shows. It works for ten minutes and once only."
            required
          />
          <TextInput
            id="enroll-name"
            name="name"
            size="md"
            autoComplete="off"
            labelText="Name"
            helperText="The name this screen shows here. Required for a new screen."
          />
          <div>
            <Button kind="primary" size="md" type="submit">
              Enroll
            </Button>
          </div>
        </Stack>
      </form>
    </SectionTile>
  );
}

function RevokeConfirmation({ display }: { display: DisplayView }) {
  return (
    <div className="admin-confirm" role="group" aria-label={`Confirm revoking ${display.name}`}>
      <p className="cds--type-body-compact-01">
        {`Revoke “${display.name}” (${appLabel(display.app)})? It stops reading within five minutes and is never resumed; getting it back means enrolling it again as a new display.`}
      </p>
      <div className="admin-actions">
        <form method="post" action={DISPLAYS_PAGE_ACTIONS.revoke} className="admin-actions__form">
          <Hidden name="display_id" value={display.display_id} />
          <Button kind="danger" size="sm" type="submit" aria-label={`Revoke display ${display.name}`}>
            Revoke display
          </Button>
        </form>
        <Button kind="ghost" size="sm" href={DISPLAYS_PAGE_PATH}>
          Keep it
        </Button>
      </div>
    </div>
  );
}

/** The first press of a revoke: a GET that renders the page with the confirmation in this screen's row. */
function RevokeAsk({ display }: { display: DisplayView }) {
  return (
    <form method="get" action={DISPLAYS_PAGE_PATH} className="admin-actions__form">
      <Hidden name="confirm" value={display.display_id} />
      <Button kind="ghost" size="sm" type="submit" aria-label={`Revoke ${display.name}…`}>
        Revoke
      </Button>
    </form>
  );
}

/** Rename, suspend or resume are one press each; revoke asks first. A revoked screen offers nothing. */
function DisplayActions({ display }: { display: DisplayView }) {
  if (display.revoked_at !== null) return null;
  return (
    <div className="admin-actions">
      <form method="post" action={DISPLAYS_PAGE_ACTIONS.rename} className="admin-actions__form">
        <Hidden name="display_id" value={display.display_id} />
        <TextInput
          id={`rename-${display.display_id}`}
          name="name"
          size="sm"
          autoComplete="off"
          labelText="New name"
          defaultValue={display.name}
          required
        />
        <Button kind="ghost" size="sm" type="submit" aria-label={`Rename ${display.name}`}>
          Rename
        </Button>
      </form>
      {display.suspended_at === null ? (
        <form method="post" action={DISPLAYS_PAGE_ACTIONS.suspend} className="admin-actions__form">
          <Hidden name="display_id" value={display.display_id} />
          <Button kind="ghost" size="sm" type="submit" aria-label={`Suspend ${display.name}`}>
            Suspend
          </Button>
        </form>
      ) : (
        <form method="post" action={DISPLAYS_PAGE_ACTIONS.resume} className="admin-actions__form">
          <Hidden name="display_id" value={display.display_id} />
          <Button kind="ghost" size="sm" type="submit" aria-label={`Resume ${display.name}`}>
            Resume
          </Button>
        </form>
      )}
      {display.suspended_at === null ? null : (
        <span className="admin-person__detail">Resume it before entering its new code.</span>
      )}
      <RevokeAsk display={display} />
    </div>
  );
}

function DisplaysTable({ input, displays }: { input: DisplaysPageInput; displays: readonly DisplayView[] }) {
  const title = "Screens";
  if (displays.length === 0) {
    return (
      <EmptySection
        title={title}
        line="No enrolled screens yet: open the app's display entry on the screen, then enter the code it shows above to enroll it."
      />
    );
  }
  return (
    <TableContainer title={title} description="The screens the kernel enrolled, the app each runs and its state.">
      <Table size="md" useZebraStyles={false} aria-label={title}>
        <TableHead>
          <TableRow>
            <TableHeader>Screen</TableHeader>
            <TableHeader className="admin-wide-only">App</TableHeader>
            <TableHeader>State</TableHeader>
            <TableHeader>Actions</TableHeader>
          </TableRow>
        </TableHead>
        <TableBody>
          {displays.map((display) => {
            const confirming = input.confirm === display.display_id && display.revoked_at === null;
            return (
              <TableRow key={display.display_id} data-display-id={display.display_id}>
                <TableCell>
                  <div className="admin-person">
                    <span className="admin-person__name">{display.name}</span>
                    <DiagnosticIdentifier
                      value={display.display_id}
                      config={{
                        label: "display id",
                        behaviour:
                          display.display_id.length <= ID_FULL_LENGTH
                            ? { mode: "full" }
                            : { mode: "elided", edge: ID_EDGE },
                      }}
                    />
                    <span className="admin-person__detail admin-narrow-only">{appLabel(display.app)}</span>
                  </div>
                </TableCell>
                <TableCell className="admin-wide-only">{appLabel(display.app)}</TableCell>
                <TableCell>
                  <DisplayState display={display} />
                </TableCell>
                <TableCell>{confirming ? <RevokeConfirmation display={display} /> : <DisplayActions display={display} />}</TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </TableContainer>
  );
}

/** The page as one HTML document, inside the admin shell. */
export function displaysPage(input: DisplaysPageInput, nav?: readonly AdminNavItem[]): string {
  const { displays } = input;
  const sections: { key: string; node: ReactNode }[] = [];
  if (displays !== undefined) {
    sections.push({ key: "enroll", node: <EnrollForm displays={displays} /> });
    sections.push({ key: "displays", node: <DisplaysTable input={input} displays={displays} /> });
    sections.push({
      key: "note",
      node: (
        <p className="cds--type-helper-text-01">
          Every enrollment, rename, suspension, resumption and revoke is in the audit log under your name. Times are UTC.
        </p>
      ),
    });
  }
  return adminDocument({
    nav,
    title: "Displays",
    active: "displays",
    children: (
      /* Each section is its own full-span column, so a wide table scrolls inside its container on a phone. */
      <Grid className="cds--css-grid--with-row-gap">
        <Column sm={4} md={8} lg={16}>
          <Stack gap={5}>
            <Heading className="cds--type-heading-04">Displays</Heading>
            <p className="cds--type-body-01">
              The screens an app runs unattended. A screen holds only the read scopes its roles give it and never
              writes. Enroll one from the code it shows, then grant it roles on the Authorization page.
            </p>
            {input.notice === undefined ? null : noticeOf(input.notice, input.correlationId)}
          </Stack>
        </Column>
        {sections.map((section) => (
          <Column key={section.key} sm={4} md={8} lg={16}>
            {section.node}
          </Column>
        ))}
      </Grid>
    ),
  });
}
