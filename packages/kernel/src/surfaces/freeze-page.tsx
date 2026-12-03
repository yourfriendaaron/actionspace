/**
 * The kill switch: the freezes in force, a control that freezes one capability
 * and a release for each freeze after an inline confirmation, inside the admin
 * shell, server-rendered with zero client JavaScript.
 *
 * - It renders what `list_frozen_capabilities` returned and decides nothing:
 *   which capabilities are frozen, which can be, and which app registers each
 *   come from the kernel (`DSN-10`).
 * - Both changes are same-origin form POSTs (`freeze-admin.ts`). A release
 *   form carries the capability and the instant its freeze was thrown, so a
 *   form whose freeze has since been released and thrown again is refused
 *   (`409`), not applied to a freeze its reader never saw.
 * - Release asks first without a script: the button is a GET that renders the
 *   page with the confirmation inline in that freeze's row, naming the
 *   capability and its app, and holding the POST. Freezing is one press: it
 *   removes nothing and a release undoes it.
 * - A capability reads as its title, with its audit words beside a title two
 *   capabilities share (`admin-labels.ts`, `DSN-07`). A row also shows the
 *   capability's name through `DiagnosticIdentifier`, the diagnostic form:
 *   the name is what the audit log and the runbook carry. An error's
 *   correlation id shows through `ScreenState` (`DSN-09`).
 * - The page is rendered whole per request, so it has no loading state.
 * - Its agent-client section (`IDN-11`) renders what `list_service_principals`
 *   returned for the registered agent clients that are not revoked: suspend
 *   every one in one press, or one at a time, and resume one after an inline
 *   confirmation, as a release asks. Suspending is one press: it stops every
 *   token for the client and resume undoes it. Resume asks first because it
 *   lets the client act again, and resumes the one client named, never every
 *   suspended client: one may be suspended over a leaked secret.
 * - Its signing-key section renders what `list_signing_keys` returned: the
 *   active key, its age and the next rotation due. "Rotate now" and "Rotate:
 *   key compromised" each ask first, as a release asks, and the POST carries
 *   the key id read, so a rotation another made since is refused (`409`).
 *
 * SECURITY (`SEC-07`): every value is a React child or attribute, so React
 * escapes it; no `dangerouslySetInnerHTML`, inline `<style>` or `<script>`.
 */

import {
  Button,
  Column,
  Grid,
  Heading,
  InlineNotification,
  Select,
  SelectItem,
  SelectItemGroup,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableHeader,
  TableRow,
} from "@carbon/react";
import { DiagnosticIdentifier, ScreenState } from "@yourfriendaaron/design-system";
import type { ReactNode } from "react";
import { actionToDo, appLabel } from "./admin-labels.js";
import { ADMIN_FREEZE_PATH, adminDocument } from "./admin-shell.js";
import type { AdminNavItem } from "./admin-shell.js";
import { formatInstant } from "./spend-page.js";
import { EmptySection, SectionTile } from "./admin-section.js";

/** The page's one path; the sign-in callback may return here. */
export const FREEZE_PAGE_PATH = ADMIN_FREEZE_PATH;

/** The change routes, one per action. */
export const FREEZE_PAGE_ACTIONS = {
  freeze: `${FREEZE_PAGE_PATH}/freeze`,
  release: `${FREEZE_PAGE_PATH}/release`,
  suspendAll: `${FREEZE_PAGE_PATH}/suspend-agent-clients`,
  suspend: `${FREEZE_PAGE_PATH}/suspend-agent-client`,
  resume: `${FREEZE_PAGE_PATH}/resume-agent-client`,
  rotate: `${FREEZE_PAGE_PATH}/rotate-signing-key`,
} as const;

export type FreezePageAction = keyof typeof FREEZE_PAGE_ACTIONS;

/**
 * What a completed change says: a freeze thrown, one already in force, one
 * released; every agent client suspended, one suspended, one resumed; the
 * signing key rotated, or rotated with every previous key revoked.
 */
export const FREEZE_PAGE_OUTCOMES = [
  "freeze",
  "already",
  "release",
  "suspendAll",
  "suspend",
  "resume",
  "rotate",
  "rotateCompromised",
] as const;

/** Which rotation is being confirmed: with the overlap, or revoking every previous key. */
export const ROTATE_CONFIRMS = ["plain", "compromised"] as const;

export type RotateConfirm = (typeof ROTATE_CONFIRMS)[number];

/** `list_signing_keys`'s output as the page reads it, and the instant it was read, which a key's age is counted to. */
export interface SigningKeysView {
  active?: { key_id: string; activated_at: string; next_due_at: string } | undefined;
  read_at: string;
}

export type FreezePageOutcome = (typeof FREEZE_PAGE_OUTCOMES)[number];

/** `list_frozen_capabilities`'s output, as the page reads it. */
export interface FreezeListView {
  frozen: {
    capability: string;
    app?: string | undefined;
    title?: string | undefined;
    action?: string | undefined;
    frozen_at: string;
  }[];
  freezable: { capability: string; app: string; title: string; action: string }[];
}

/** One registered agent client that is not revoked, from `list_service_principals`. */
export interface AgentClientView {
  id: string;
  name: string;
  /** `null` while it is not suspended. */
  suspended_at: string | null;
}

/** What a request produced beside the list: a confirmation, or a refusal mapped from the error's `code` (`ERR-03`). */
export type FreezePageNotice =
  | { kind: "done"; outcome: FreezePageOutcome }
  | { kind: "denied" }
  | { kind: "signedOut" }
  | { kind: "unknownCapability" }
  | { kind: "protected" }
  | { kind: "notFrozen" }
  | { kind: "changed" }
  | { kind: "incomplete" }
  | { kind: "unreadable" }
  | { kind: "frozen" }
  | { kind: "overLimit"; retryAfterSeconds: number }
  | { kind: "principalGone" }
  | { kind: "principalRevoked" }
  | { kind: "keyChanged" }
  | { kind: "rotateUnreadable" }
  | { kind: "error" };

export interface FreezePageInput {
  /** This request's correlation id (`ERR-02`), which an error state shows. */
  correlationId: string;
  listing?: FreezeListView | undefined;
  notice?: FreezePageNotice | undefined;
  /** The capability whose release is being confirmed. */
  confirm?: string | undefined;
  /** The agent clients; absent when they could not be read, which the section says. */
  agents?: readonly AgentClientView[] | undefined;
  /** The agent client whose resume is being confirmed. */
  confirmResume?: string | undefined;
  /** The signing keys; absent when they could not be read, which the section says. */
  keys?: SigningKeysView | undefined;
  /** The rotation being confirmed. */
  confirmRotate?: RotateConfirm | undefined;
}

const DONE_COPY: Readonly<Record<FreezePageOutcome, string>> = {
  freeze: "Frozen. Every call to it is refused within five seconds, until you release it.",
  already: "It was already frozen. That freeze stays in force.",
  release: "Released. The capability runs again within five seconds.",
  suspendAll:
    "Every agent client is suspended. None can get a token until you resume it, and each one's sign-ins have ended. People's own sessions are untouched.",
  suspend: "Suspended. The agent client cannot get a token until you resume it, and its sign-ins have ended.",
  resume: "Resumed. The agent client can get tokens again once each person signs in to it again.",
  rotate:
    "Rotated. A new key signs every token from now on; the previous key keeps verifying for the next 16 minutes, so nobody is signed out.",
  rotateCompromised:
    "Rotated, and every previous key is revoked. Apps refuse tokens they signed within five minutes; people stay signed in, because their sessions renew with the new key.",
};

/** The longest capability name shown whole; a longer one keeps both ends. */
const NAME_FULL_LENGTH = 40;
const NAME_EDGE = 16;

type Named = { capability: string; app?: string | undefined; title?: string | undefined; action?: string | undefined };

/**
 * Each capability's words: its title, and where two on the page share a
 * title, the audit words that tell them apart. A name no app registers has
 * no title to show.
 */
function labelsOf(listing: FreezeListView): (entry: Named) => string {
  const uses = new Map<string, number>();
  for (const entry of [...listing.frozen, ...listing.freezable]) {
    if (entry.title !== undefined) uses.set(entry.title, (uses.get(entry.title) ?? 0) + 1);
  }
  return (entry) => {
    if (entry.title === undefined) return "A capability no app registers";
    if ((uses.get(entry.title) ?? 0) < 2 || entry.action === undefined || entry.app === undefined) return entry.title;
    return `${entry.title} (${actionToDo(entry.action, entry.app)})`;
  };
}

/** The app that registers a frozen name, in the reader's words. */
function appOf(entry: Named): string {
  return entry.app === undefined ? "No app" : appLabel(entry.app);
}

function noticeOf(notice: FreezePageNotice, correlationId: string): ReactNode {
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
            detail: "The kill switch is for kernel administrators. An administrator can freeze or release a capability.",
          }}
        />
      );
    case "signedOut":
      return error("Sign in to continue: your session has ended. Sign in again, then retry.");
    case "unknownCapability":
      return error("Nothing was frozen. That capability is not one any app registers. Reload the page and choose again.");
    case "protected":
      return error(
        "Nothing was frozen. The kill switch's own capabilities cannot be frozen: frozen, the switch could not be thrown, read or released, or stop an agent client.",
      );
    case "notFrozen":
      return error("Nothing was released. No freeze is in force on that capability any more. Review the list below.");
    case "changed":
      return error(
        "Nothing was released. That freeze was released and thrown again since this page loaded. Review the list below and try again.",
      );
    case "incomplete":
      return error("The change was not made. The form was incomplete. Reload the page and try again.");
    case "unreadable":
      return error(
        "Nothing was released. The kernel could not confirm the kill switch's state or your access just now, and a release is refused until it can. Try again in a minute.",
      );
    case "frozen":
      return <ScreenState state={{ kind: "frozen" }} />;
    case "overLimit":
      return <ScreenState state={{ kind: "overLimit", retryAfterSeconds: notice.retryAfterSeconds }} />;
    case "principalGone":
      return error("Nothing was changed. That agent client is not one the kernel holds any more. Review the list below.");
    case "principalRevoked":
      return error(
        "Nothing was changed. That agent client is revoked, and a revoked client stays revoked. Review the list below.",
      );
    case "keyChanged":
      return error(
        "Nothing was rotated. The signing key changed since this page loaded: another rotation ran. Review the key below and rotate again if you still need to.",
      );
    case "rotateUnreadable":
      return error(
        "Nothing was rotated. The kernel could not confirm the kill switch's state or your access just now, and a rotation is refused until it can. Try again in a minute.",
      );
    case "error":
      return error("The page could not be loaded or the change could not be made. Try again.");
  }
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Whole days from `from` to `to`, in words. */
function ageOf(from: string, to: string): string {
  const days = Math.max(0, Math.floor((Date.parse(to) - Date.parse(from)) / DAY_MS));
  if (days === 0) return "less than a day old";
  return days === 1 ? "1 day old" : `${days} days old`;
}

const ROTATE_COPY: Readonly<Record<RotateConfirm, { ask: string; button: string; question: string }>> = {
  plain: {
    ask: "Rotate now…",
    button: "Rotate now",
    question:
      "Rotate the signing key now? A new key signs from now on, and the current key keeps verifying for 16 minutes, so nobody is signed out.",
  },
  compromised: {
    ask: "Rotate: key compromised…",
    button: "Rotate and revoke every previous key",
    question:
      "Rotate and revoke every previous key? Apps refuse every token those keys signed within five minutes. People stay signed in: their sessions renew with the new key. A revoked key is never restored.",
  },
};

function RotateConfirmation({ active, kind }: { active: { key_id: string }; kind: RotateConfirm }) {
  const copy = ROTATE_COPY[kind];
  return (
    <div className="admin-confirm" role="group" aria-label="Confirm rotating the signing key">
      <p className="cds--type-body-compact-01">{copy.question}</p>
      <div className="admin-actions">
        <form method="post" action={FREEZE_PAGE_ACTIONS.rotate} className="admin-actions__form">
          <Hidden name="expected_kid" value={active.key_id} />
          <Hidden name="compromised" value={kind === "compromised" ? "true" : "false"} />
          <Button kind="danger" size="sm" type="submit">
            {copy.button}
          </Button>
        </form>
        <Button kind="ghost" size="sm" href={FREEZE_PAGE_PATH}>
          Keep the current key
        </Button>
      </div>
    </div>
  );
}

/**
 * The first press of a rotation: a GET that renders the page with its
 * confirmation in the keys section. A bordered button, as Cloud agents' pause
 * asks, so it sits on the section's edge rather than inset like a ghost's text.
 */
function RotateAsk({ kind }: { kind: RotateConfirm }) {
  return (
    <form method="get" action={FREEZE_PAGE_PATH} className="admin-actions__form">
      <Hidden name="confirm_rotate" value={kind} />
      <Button kind={kind === "compromised" ? "danger--tertiary" : "tertiary"} size="sm" type="submit">
        {ROTATE_COPY[kind].ask}
      </Button>
    </form>
  );
}

function SigningKeys({ input }: { input: FreezePageInput }) {
  const title = "Signing keys";
  const keys = input.keys;
  if (keys === undefined) {
    return (
      <SectionTile title={title}>
        <ScreenState
          state={{
            kind: "error",
            correlationId: input.correlationId,
            detail: "The signing keys could not be read just now, so the key cannot be rotated from here. Reload the page.",
          }}
        />
      </SectionTile>
    );
  }
  const active = keys.active;
  if (active === undefined) {
    return (
      <EmptySection
        title={title}
        line="No active signing key: the kernel creates its first when it starts, so restart it, then reload this page."
      />
    );
  }
  return (
    <SectionTile
      title={title}
      description="The kernel signs every token with one key and rotates it every 30 days. Rotate now after a scheduled change; if the key may have leaked, rotate and revoke every previous key."
    >
      <dl className="admin-record">
        <dt className="admin-record__label">Active key</dt>
        <dd className="admin-record__value">
          <DiagnosticIdentifier
            value={active.key_id}
            config={{
              label: "key id",
              behaviour: active.key_id.length <= ID_FULL_LENGTH ? { mode: "full" } : { mode: "elided", edge: NAME_EDGE },
            }}
          />
        </dd>
        <dt className="admin-record__label">Active since</dt>
        <dd className="admin-record__value">
          <time dateTime={active.activated_at}>{formatInstant(active.activated_at)}</time>
          {", "}
          <span className="admin-record__words">{ageOf(active.activated_at, keys.read_at)}</span>
        </dd>
        <dt className="admin-record__label">Next rotation due</dt>
        <dd className="admin-record__value">
          <time dateTime={active.next_due_at}>{formatInstant(active.next_due_at)}</time>
        </dd>
      </dl>
      {input.confirmRotate === undefined ? (
        <div className="admin-equal-buttons">
          <RotateAsk kind="plain" />
          <RotateAsk kind="compromised" />
        </div>
      ) : (
        <RotateConfirmation active={active} kind={input.confirmRotate} />
      )}
    </SectionTile>
  );
}

function Hidden({ name, value }: { name: string; value: string }) {
  return <input type="hidden" name={name} value={value} />;
}

function FreezeForm({ listing, label }: { listing: FreezeListView; label: (entry: Named) => string }) {
  const apps = [...new Set(listing.freezable.map((entry) => entry.app))];
  return (
    <SectionTile title="Freeze a capability">
      <form method="post" action={FREEZE_PAGE_ACTIONS.freeze}>
        <Stack gap={5}>
          <Select
            id="freeze-capability"
            name="capability"
            size="md"
            labelText="Capability"
            helperText="Every call to it is refused, for everyone and on every surface, within five seconds. Nothing is removed; releasing the freeze lets it run again."
            defaultValue=""
            required
          >
            <SelectItem value="" text="Choose a capability" disabled hidden />
            {apps.map((app) => (
              <SelectItemGroup key={app} label={appLabel(app)}>
                {listing.freezable
                  .filter((entry) => entry.app === app)
                  .map((entry) => ({ entry, text: label(entry) }))
                  .sort((a, b) => a.text.localeCompare(b.text, "en"))
                  .map(({ entry, text }) => (
                    <SelectItem key={entry.capability} value={entry.capability} text={text} />
                  ))}
              </SelectItemGroup>
            ))}
          </Select>
          <div>
            {/* A freeze stops a capability for everyone: drawn as the page's other emergency stops are. */}
            <Button kind="danger" size="md" type="submit">
              Freeze
            </Button>
          </div>
        </Stack>
      </form>
    </SectionTile>
  );
}

function ReleaseConfirmation({ row, name }: { row: FreezeListView["frozen"][number]; name: string }) {
  return (
    <div className="admin-confirm" role="group" aria-label={`Confirm releasing the freeze on ${name}`}>
      <p className="cds--type-body-compact-01">
        {`Release the freeze on “${name}” (${appOf(row)})? Every caller can run it again within five seconds.`}
      </p>
      <div className="admin-actions">
        <form method="post" action={FREEZE_PAGE_ACTIONS.release} className="admin-actions__form">
          <Hidden name="capability" value={row.capability} />
          <Hidden name="frozen_at" value={row.frozen_at} />
          <Button kind="danger" size="sm" type="submit" aria-label={`Release freeze on ${name}`}>
            Release freeze
          </Button>
        </form>
        <Button kind="ghost" size="sm" href={FREEZE_PAGE_PATH}>
          Keep frozen
        </Button>
      </div>
    </div>
  );
}

/** The first press of a release: a GET that renders the page with the confirmation in this freeze's row. */
function ReleaseAsk({ row, name }: { row: FreezeListView["frozen"][number]; name: string }) {
  return (
    <form method="get" action={FREEZE_PAGE_PATH} className="admin-actions__form">
      <Hidden name="confirm" value={row.capability} />
      <Button kind="ghost" size="sm" type="submit" aria-label={`Release the freeze on ${name}…`}>
        Release
      </Button>
    </form>
  );
}

function FrozenTable({ input, listing, label }: { input: FreezePageInput; listing: FreezeListView; label: (entry: Named) => string }) {
  const title = "Freezes in force";
  if (listing.frozen.length === 0) {
    return (
      <EmptySection title={title} line="No freezes in force: every capability is running, and a freeze set above stops one for every caller." />
    );
  }
  return (
    <TableContainer title={title} description="Capabilities every caller is refused until the freeze is released.">
      <Table size="md" useZebraStyles={false} aria-label={title}>
        <TableHead>
          <TableRow>
            <TableHeader>Capability</TableHeader>
            <TableHeader className="admin-wide-only">App</TableHeader>
            <TableHeader className="admin-wide-only">Frozen</TableHeader>
            <TableHeader className="admin-wide-only">Actions</TableHeader>
          </TableRow>
        </TableHead>
        <TableBody>
          {listing.frozen.map((row) => {
            const name = label(row);
            const confirming = input.confirm === row.capability;
            return (
              <TableRow key={row.capability}>
                <TableCell>
                  <div className="admin-person">
                    <span className="admin-person__name">{name}</span>
                    <DiagnosticIdentifier
                      value={row.capability}
                      config={{
                        label: "capability name",
                        behaviour:
                          row.capability.length <= NAME_FULL_LENGTH ? { mode: "full" } : { mode: "elided", edge: NAME_EDGE },
                      }}
                    />
                    <span className="admin-person__detail admin-narrow-only">
                      {`${appOf(row)}, frozen `}
                      <time dateTime={row.frozen_at}>{formatInstant(row.frozen_at)}</time>
                    </span>
                  </div>
                  {confirming ? (
                    <ReleaseConfirmation row={row} name={name} />
                  ) : (
                    /* Below `md` the row is this one cell, so its action sits under the capability. */
                    <div className="admin-narrow-only">
                      <ReleaseAsk row={row} name={name} />
                    </div>
                  )}
                </TableCell>
                <TableCell className="admin-wide-only">{appOf(row)}</TableCell>
                <TableCell className="admin-wide-only">
                  <time dateTime={row.frozen_at}>{formatInstant(row.frozen_at)}</time>
                </TableCell>
                <TableCell className="admin-wide-only">{confirming ? null : <ReleaseAsk row={row} name={name} />}</TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </TableContainer>
  );
}

/** The longest agent client id shown whole; a longer one keeps both ends. */
const ID_FULL_LENGTH = 40;

function ResumeConfirmation({ agent }: { agent: AgentClientView }) {
  return (
    <div className="admin-confirm" role="group" aria-label={`Confirm resuming ${agent.name}`}>
      <p className="cds--type-body-compact-01">
        {`Resume “${agent.name}”? It can get tokens again, for each person who signs in to it again.`}
      </p>
      <div className="admin-actions">
        <form method="post" action={FREEZE_PAGE_ACTIONS.resume} className="admin-actions__form">
          <Hidden name="id" value={agent.id} />
          <Button kind="danger" size="sm" type="submit" aria-label={`Resume ${agent.name}`}>
            Resume
          </Button>
        </form>
        <Button kind="ghost" size="sm" href={FREEZE_PAGE_PATH}>
          Keep suspended
        </Button>
      </div>
    </div>
  );
}

/** Suspend is one press; resume is a GET that renders the page with its confirmation in this client's row. */
function AgentAction({ agent }: { agent: AgentClientView }) {
  if (agent.suspended_at === null) {
    return (
      <form method="post" action={FREEZE_PAGE_ACTIONS.suspend} className="admin-actions__form">
        <Hidden name="id" value={agent.id} />
        <Button kind="ghost" size="sm" type="submit" aria-label={`Suspend ${agent.name}`}>
          Suspend
        </Button>
      </form>
    );
  }
  return (
    <form method="get" action={FREEZE_PAGE_PATH} className="admin-actions__form">
      <Hidden name="confirm_resume" value={agent.id} />
      <Button kind="ghost" size="sm" type="submit" aria-label={`Resume ${agent.name}…`}>
        Resume
      </Button>
    </form>
  );
}

function AgentState({ agent }: { agent: AgentClientView }) {
  if (agent.suspended_at === null) return <>Active</>;
  return (
    <>
      {"Suspended "}
      <time dateTime={agent.suspended_at}>{formatInstant(agent.suspended_at)}</time>
    </>
  );
}

function AgentClients({ input }: { input: FreezePageInput }) {
  const title = "Agent clients";
  const agents = input.agents;
  if (agents === undefined) {
    return (
      <SectionTile title={title}>
        <ScreenState
          state={{
            kind: "error",
            correlationId: input.correlationId,
            detail: "The agent clients could not be read just now, so none can be suspended from here. Reload the page.",
          }}
        />
      </SectionTile>
    );
  }
  if (agents.length === 0) {
    return (
      <EmptySection title={title} line="No agent clients: none is registered, so there is nothing to suspend." />
    );
  }
  const active = agents.filter((agent) => agent.suspended_at === null).length;
  return (
    <Stack gap={5}>
      <SectionTile title="Suspend every agent client">
        <form method="post" action={FREEZE_PAGE_ACTIONS.suspendAll}>
          <Stack gap={5}>
            <p className="cds--type-body-01">
              {active === 0
                ? "Every agent client is suspended. Resume one from its row below."
                : "Stop every agent client from getting a token, at once, and end each one's sign-ins. People's own sessions keep working. Resume each client from its row below."}
            </p>
            {active === 0 ? null : (
              <div>
                <Button kind="danger" size="md" type="submit">
                  Suspend every agent client
                </Button>
              </div>
            )}
          </Stack>
        </form>
      </SectionTile>
      <TableContainer title={title} description="The agent clients registered with the kernel, and whether each can get tokens.">
        <Table size="md" useZebraStyles={false} aria-label={title}>
          <TableHead>
            <TableRow>
              <TableHeader>Client</TableHeader>
              <TableHeader className="admin-wide-only">State</TableHeader>
              <TableHeader className="admin-wide-only">Actions</TableHeader>
            </TableRow>
          </TableHead>
          <TableBody>
            {agents.map((agent) => {
              const confirming = agent.suspended_at !== null && input.confirmResume === agent.id;
              return (
                <TableRow key={agent.id}>
                  <TableCell>
                    <div className="admin-person">
                      <span className="admin-person__name">{agent.name}</span>
                      <DiagnosticIdentifier
                        value={agent.id}
                        config={{
                          label: "client id",
                          behaviour: agent.id.length <= ID_FULL_LENGTH ? { mode: "full" } : { mode: "elided", edge: NAME_EDGE },
                        }}
                      />
                      <span className="admin-person__detail admin-narrow-only">
                        <AgentState agent={agent} />
                      </span>
                    </div>
                    {confirming ? (
                      <ResumeConfirmation agent={agent} />
                    ) : (
                      <div className="admin-narrow-only">
                        <AgentAction agent={agent} />
                      </div>
                    )}
                  </TableCell>
                  <TableCell className="admin-wide-only">
                    <AgentState agent={agent} />
                  </TableCell>
                  <TableCell className="admin-wide-only">{confirming ? null : <AgentAction agent={agent} />}</TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </TableContainer>
    </Stack>
  );
}

/** The page as one HTML document, inside the admin shell. */
export function freezePage(input: FreezePageInput, nav?: readonly AdminNavItem[]): string {
  const { listing } = input;
  const sections: { key: string; node: ReactNode }[] = [];
  if (listing !== undefined) {
    const label = labelsOf(listing);
    sections.push({ key: "freeze", node: <FreezeForm listing={listing} label={label} /> });
    sections.push({ key: "frozen", node: <FrozenTable input={input} listing={listing} label={label} /> });
    sections.push({ key: "agents", node: <AgentClients input={input} /> });
    sections.push({ key: "keys", node: <SigningKeys input={input} /> });
    sections.push({
      key: "note",
      node: (
        <p className="cds--type-helper-text-01">
          Each freeze, release, suspension, resumption and rotation is in the audit log under your name. The kill switch&apos;s
          own capabilities cannot be frozen, so they are not offered.
        </p>
      ),
    });
  }
  return adminDocument({
    nav,
    title: "Kill switch",
    active: "freeze",
    children: (
      /* Each section is its own full-span column, so a wide table scrolls inside its container on a phone. */
      <Grid className="cds--css-grid--with-row-gap">
        <Column sm={4} md={8} lg={16}>
          <Stack gap={5}>
            <Heading className="cds--type-heading-04">Kill switch</Heading>
            <p className="cds--type-body-01">
              Stop one capability for everyone, on every surface, while the rest of the platform keeps running. A
              frozen capability stays refused until its freeze is released here. Below it, stop the agent clients
              acting for people, or rotate the key that signs every token. Times are UTC.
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
