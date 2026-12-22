/**
 * The kernel spend page: usage and limits
 * together, server-rendered Carbon (`ADR-0020`, `DSN-14`) with zero client
 * JavaScript, inside the admin shell (`admin-shell.tsx`).
 *
 * - It renders what two capabilities returned, `read_budget_spend` and
 *   `read_spend_policy`, and nothing it computed: the effective limit, its
 *   source and each app's pending/current status come from the server
 *   (`DSN-10`). The only joins here are display lookups (subject → label).
 * - Every mutation is a same-origin form POST carrying the policy revision it
 *   was read at, so a stale form is refused (`409`), not a lost update.
 * - No machine identifier is human-facing text (`DSN-07`): subjects, buckets,
 *   sources and apps go through label maps; a subject the kernel holds no label
 *   for reads as an unknown person. The one exception is an error's
 *   correlation id, which `ScreenState` shows elided through
 *   `DiagnosticIdentifier` (`DSN-09`).
 * - Refusals and failures are `DSN-09`'s states, rendered by the design
 *   system's `ScreenState`. Its error state always renders a Carbon
 *   `CopyButton`, which does nothing on this page because the page runs no
 *   script; the component offers no way to omit it. The full id is the
 *   response's `x-correlation-id` header and the server's log line.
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
import { ScreenState } from "@yourfriendaaron/design-system";
import type { ReactNode } from "react";
import { ADMIN_SPEND_PATH, adminDocument } from "./admin-shell.js";
import type { AdminNavItem } from "./admin-shell.js";
import { appLabel, spendAppsLabel } from "./admin-labels.js";
import { EmptySection, SectionTile } from "./admin-section.js";

/** The page's one path; the sign-in callback may return here. */
export const SPEND_PAGE_PATH = ADMIN_SPEND_PATH;

/** The mutation routes, one per write capability. */
export const SPEND_PAGE_ACTIONS = {
  default: `${SPEND_PAGE_PATH}/defaults`,
  override: `${SPEND_PAGE_PATH}/overrides`,
  clear: `${SPEND_PAGE_PATH}/overrides/clear`,
} as const;

export type SpendPageAction = keyof typeof SPEND_PAGE_ACTIONS;

/** `read_budget_spend`'s output, as the page reads it. */
export interface SpendUsageView {
  by_app: { app: string; currency: string; amount: string }[];
  by_owner_bucket: {
    app: string;
    budget_subject: string;
    bucket: string;
    allocated: boolean;
    currency: string;
    amount: string;
  }[];
  by_actor: {
    app: string;
    budget_subject: string;
    bucket: string;
    allocated: boolean;
    principal_sub: string;
    currency: string;
    amount: string;
  }[];
  principals: { sub: string; kind: "user" | "service" | "unknown"; label: string | null }[];
}

/** `read_spend_policy`'s output, as the page reads it. */
export interface SpendPolicyView {
  revision: number;
  defaults: { bucket: string; currency: string; amount: string; revision: number }[];
  sync: {
    app: string;
    persisted_revision: number | null;
    persisted_at: string | null;
    status: "current" | "pending";
  }[];
  users: {
    subject: string;
    email: string;
    display_name: string | null;
    apps: string[];
    effective: { bucket: string; currency: string; amount: string; source: "default" | "override" }[];
  }[];
}

/**
 * What a request produced beside the data: a confirmation after a write, or a
 * refusal mapped from the error envelope's `code` (`ERR-03`).
 */
export type SpendPageNotice =
  | { kind: "saved"; action: SpendPageAction }
  | { kind: "denied" }
  | { kind: "signedOut" }
  | { kind: "stale"; correlationId: string }
  | { kind: "invalid"; detail: string; aboutAmount: boolean; correlationId: string }
  | { kind: "unknownPerson"; correlationId: string }
  | { kind: "incomplete" }
  | { kind: "frozen" }
  | { kind: "overLimit"; retryAfterSeconds: number }
  | { kind: "error"; correlationId: string | null };

export interface SpendPageInput {
  /** The UTC day the usage covers, `YYYY-MM-DD`. */
  day: string;
  /** This request's correlation id (`ERR-02`), which an error state shows. */
  correlationId: string;
  usage?: SpendUsageView | undefined;
  policy?: SpendPolicyView | undefined;
  notice?: SpendPageNotice | undefined;
}

const BUCKET_LABELS: Readonly<Record<string, string>> = {
  chat: "Chat",
  background: "Background",
  unallocated: "Unallocated",
  unreported: "Unallocated (reported before owner attribution)",
};

const SOURCE_LABELS: Readonly<Record<"default" | "override", string>> = {
  default: "Platform default",
  override: "Override",
};

const SAVED_COPY: Readonly<Record<SpendPageAction, string>> = {
  default: "The platform default is saved.",
  override: "The override is saved.",
  clear: "The override is cleared; the platform default applies.",
};


function bucketLabel(bucket: string): string {
  return BUCKET_LABELS[bucket] ?? "Unallocated";
}

/**
 * Numeric text as dollars and cents, rounded half-up. String and BigInt
 * arithmetic only, so no amount passes through a float and the digits behind
 * the cent stay in the record, not on the page. Text that is not a plain
 * non-negative decimal is shown as received.
 */
export function formatUsd(amount: string): string {
  const match = /^(\d+)(?:\.(\d*))?$/.exec(amount);
  if (match === null) return `$${amount}`;
  const whole = match[1] ?? "0";
  const fraction = match[2] ?? "";
  const cents = BigInt(whole) * 100n + BigInt(fraction.slice(0, 2).padEnd(2, "0"));
  const rounded = (fraction[2] ?? "0") >= "5" ? cents + 1n : cents;
  const digits = rounded.toString().padStart(3, "0");
  return `$${digits.slice(0, -2)}.${digits.slice(-2)}`;
}

/** Whole micro-units as an exact decimal: two decimals, and up to six where the amount has them. */
export function microDecimal(micro: number): string {
  const digits = BigInt(Math.trunc(micro)).toString().padStart(7, "0");
  return `${digits.slice(0, -6)}.${digits.slice(-6).replace(/0{1,4}$/, "")}`;
}

/** True where the amount is exactly zero, however many digits it is written with. */
export function isZeroUsd(amount: string): boolean {
  return /^0*(?:\.0*)?$/.test(amount);
}

/** An ISO-8601 instant as `YYYY-MM-DD HH:MM UTC`; text the server returned, never re-zoned. */
export function formatInstant(iso: string): string {
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(iso) ? `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC` : iso;
}

/** Subject → label, from both reads; `undefined` when neither holds one. */
function labelLookup(input: SpendPageInput): (subject: string) => string | undefined {
  const labels = new Map<string, string>();
  for (const principal of input.usage?.principals ?? []) {
    if (principal.label !== null) labels.set(principal.sub, principal.label);
  }
  for (const user of input.policy?.users ?? []) {
    labels.set(user.subject, user.display_name ?? user.email);
  }
  return (subject) => labels.get(subject);
}

function ownerLabel(row: { budget_subject: string; allocated: boolean }, label: (s: string) => string | undefined): string {
  if (!row.allocated) return "No verified owner";
  return label(row.budget_subject) ?? "Unknown person";
}

/**
 * A refusal or failure as one of `DSN-09`'s states through the design system's
 * `ScreenState`, which owns the titles, the kinds (frozen and over the limit
 * are `info`) and the error state's correlation id; the page adds only the
 * detail that says what to do next. A confirmed write is not one of those
 * states and stays a Carbon success notification.
 */
function noticeOf(notice: SpendPageNotice, correlationId: string): ReactNode {
  const error = (detail: string, id: string = correlationId) => (
    <ScreenState state={{ kind: "error", correlationId: id, detail }} />
  );
  switch (notice.kind) {
    case "saved":
      return (
        <InlineNotification
          kind="success"
          lowContrast
          hideCloseButton
          title="Saved"
          subtitle={`${SAVED_COPY[notice.action]} Each app shows Pending until it confirms it has applied the change.`}
        />
      );
    case "denied":
      return (
        <ScreenState
          state={{
            kind: "denied",
            detail: "Spend tracking and limits are for kernel administrators. An administrator can grant access.",
          }}
        />
      );
    case "signedOut":
      return error("Sign in to continue: your session has ended. Sign in again, then retry.");
    case "stale":
      return error(
        "The limits changed since this page loaded. Nothing was saved. Review the current limits below and make the change again.",
        notice.correlationId,
      );
    case "invalid":
      return error(
        notice.aboutAmount
          ? `The change was not made. Enter a whole or decimal dollar amount of 0 or more. ${notice.detail}`
          : `The change was not made. ${notice.detail}`,
        notice.correlationId,
      );
    case "unknownPerson":
      return error(
        "The change was not made. That person is no longer known to the kernel. Reload the page to see who can have a limit.",
        notice.correlationId,
      );
    case "incomplete":
      return error("The change was not made. The form was incomplete. Reload the page and make the change again.");
    case "frozen":
      return <ScreenState state={{ kind: "frozen" }} />;
    case "overLimit":
      return <ScreenState state={{ kind: "overLimit", retryAfterSeconds: notice.retryAfterSeconds }} />;
    case "error":
      return error("The page could not be loaded or the change could not be made. Try again.", notice.correlationId ?? correlationId);
  }
}

/** A form's shared hidden field: the revision the page was read at. */
function Revision({ revision }: { revision: number }) {
  return <input type="hidden" name="expected_revision" value={String(revision)} />;
}

function DayField({ day }: { day: string }) {
  return <input type="hidden" name="day" value={day} />;
}

/**
 * A column's header. `wide` columns give way below `md`, their values moving
 * under the row's identity (`admin-wide-only`); `money` columns align their
 * figures at the end.
 */
interface Header {
  label: string;
  wide?: boolean;
  money?: boolean;
}

function columnClass(header: Header): { className?: string } {
  const names = [header.wide === true ? "admin-wide-only" : "", header.money === true ? "as-ds-numeric" : ""].filter(Boolean);
  return names.length === 0 ? {} : { className: names.join(" ") };
}

/** A section's table, its title inside its tile. */
function SimpleTable({
  title,
  headers,
  className,
  children,
}: {
  title: string;
  headers: (string | Header)[];
  className?: string;
  children: ReactNode;
}) {
  return (
    <TableContainer title={title} {...(className === undefined ? {} : { className })}>
      <Table size="sm" useZebraStyles={false}>
        <TableHead>
          <TableRow>
            {headers.map((entry) => {
              const header = typeof entry === "string" ? { label: entry } : entry;
              return (
                <TableHeader key={header.label} {...columnClass(header)}>
                  {header.label}
                </TableHeader>
              );
            })}
          </TableRow>
        </TableHead>
        <TableBody>{children}</TableBody>
      </Table>
    </TableContainer>
  );
}

/** A row's identity, with the values of its `wide` columns as quiet lines under it below `md`. */
function Identity({ name, narrow, children }: { name: string; narrow: string[]; children?: ReactNode }) {
  return (
    <div className="admin-person">
      <span className="admin-person__name">{name}</span>
      {narrow.map((line) => (
        <span key={line} className="admin-person__detail admin-narrow-only">
          {line}
        </span>
      ))}
      {children === undefined ? null : <div className="admin-narrow-only">{children}</div>}
    </div>
  );
}

function syncDetail(row: SpendPolicyView["sync"][number]): string {
  if (row.persisted_revision === null) {
    return `${appLabel(row.app)} has not yet confirmed any limits. It may already have persisted and applied them; without matching confirmation, the kernel cannot determine which copy it currently enforces.`;
  }
  return row.status === "current"
    ? `${appLabel(row.app)} has applied the current limits.`
    : `${appLabel(row.app)} may already have persisted and applied the latest limits, but the kernel has not received matching confirmation and cannot determine which copy it currently enforces.`;
}

function SyncSection({ policy }: { policy: SpendPolicyView }) {
  return (
    <SimpleTable
      title="Limits status"
      headers={["App", "Status", { label: "Detail", wide: true }, { label: "Last confirmed", wide: true }]}
    >
      {policy.sync.map((row) => {
        const confirmed = row.persisted_at === null ? "Never" : formatInstant(row.persisted_at);
        return (
          <TableRow key={row.app}>
            <TableCell>
              <Identity name={appLabel(row.app)} narrow={[syncDetail(row), `Last confirmed: ${confirmed}`]} />
            </TableCell>
            <TableCell>
              <Tag type={row.status === "current" ? "green" : "warm-gray"} size="sm">
                {row.status === "current" ? "Current" : "Pending"}
              </Tag>
            </TableCell>
            <TableCell className="admin-wide-only">{syncDetail(row)}</TableCell>
            <TableCell className="admin-wide-only">{confirmed}</TableCell>
          </TableRow>
        );
      })}
    </SimpleTable>
  );
}

function DefaultsSection({ policy }: { policy: SpendPolicyView }) {
  return (
    <SimpleTable title="Platform defaults" headers={["Bucket", { label: "Daily limit", money: true }]} className="admin-section--narrow">
      {policy.defaults.map((row) => (
        <TableRow key={row.bucket}>
          <TableCell>{bucketLabel(row.bucket)}</TableCell>
          <TableCell className="as-ds-numeric">{formatUsd(row.amount)}</TableCell>
        </TableRow>
      ))}
    </SimpleTable>
  );
}

/**
 * The forms sit beside the tables, not inside them: a table scrolls inside its
 * container on a phone, and a form must stay within reach.
 */
function DefaultForm({ policy, day }: { policy: SpendPolicyView; day: string }) {
  return (
    <SectionTile title="Change a platform default" className="admin-section--narrow">
      <form method="post" action={SPEND_PAGE_ACTIONS.default}>
        <Revision revision={policy.revision} />
        <DayField day={day} />
        <Stack gap={5}>
          <Select id="default-bucket" name="bucket" size="sm" labelText="Bucket">
            {policy.defaults.map((row) => (
              <SelectItem key={row.bucket} value={row.bucket} text={bucketLabel(row.bucket)} />
            ))}
          </Select>
          <TextInput
            id="default-amount"
            name="amount"
            size="sm"
            inputMode="decimal"
            labelText="New daily default, in dollars"
            required
          />
          <div>
            <Button kind="primary" size="sm" type="submit">
              Save default
            </Button>
          </div>
        </Stack>
      </form>
    </SectionTile>
  );
}

function UsageByAppSection({ usage, day }: { usage: SpendUsageView; day: string }) {
  if (usage.by_app.length === 0) {
    return (
      <EmptySection
        title="Usage by app"
        line={`No usage reported for ${day} yet: it appears here once an Anthropic-connected app reports provider spend for the day.`}
      />
    );
  }
  return (
    <SimpleTable title="Usage by app" headers={["App", { label: "Spent", money: true }]}>
      {usage.by_app.map((row) => (
        <TableRow key={`${row.app}|${row.currency}`}>
          <TableCell>{appLabel(row.app)}</TableCell>
          <TableCell className="as-ds-numeric">{formatUsd(row.amount)}</TableCell>
        </TableRow>
      ))}
    </SimpleTable>
  );
}

function OwnerSection({
  usage,
  policy,
  label,
}: {
  usage: SpendUsageView;
  policy: SpendPolicyView | undefined;
  label: (s: string) => string | undefined;
}) {
  if (usage.by_owner_bucket.length === 0) return null;
  const capOf = (subject: string, bucket: string) =>
    policy?.users.find((user) => user.subject === subject)?.effective.find((row) => row.bucket === bucket);
  return (
    <SimpleTable
      title="Usage and limits by person"
      headers={[
        "Person",
        { label: "App", wide: true },
        { label: "Bucket", wide: true },
        { label: "Spent", money: true },
        { label: "Daily limit", wide: true, money: true },
        { label: "Limit source", wide: true },
      ]}
    >
      {usage.by_owner_bucket.map((row) => {
        const cap = row.allocated ? capOf(row.budget_subject, row.bucket) : undefined;
        const limit = !row.allocated
          ? "Not assigned to anyone"
          : cap === undefined
            ? "No limit: not authorized to this app"
            : formatUsd(cap.amount);
        const source = cap === undefined ? "—" : SOURCE_LABELS[cap.source];
        return (
          <TableRow key={`${row.app}|${row.budget_subject}|${row.bucket}|${row.currency}`}>
            <TableCell>
              <Identity
                name={ownerLabel(row, label)}
                narrow={[
                  `${appLabel(row.app)} · ${bucketLabel(row.bucket)}`,
                  cap === undefined ? `Daily limit: ${limit}` : `Daily limit: ${limit} · ${source}`,
                ]}
              />
            </TableCell>
            <TableCell className="admin-wide-only">{appLabel(row.app)}</TableCell>
            <TableCell className="admin-wide-only">{bucketLabel(row.bucket)}</TableCell>
            <TableCell className="as-ds-numeric">{formatUsd(row.amount)}</TableCell>
            <TableCell className={cap === undefined ? "admin-wide-only" : "admin-wide-only as-ds-numeric"}>{limit}</TableCell>
            <TableCell className="admin-wide-only">{source}</TableCell>
          </TableRow>
        );
      })}
    </SimpleTable>
  );
}

function ActorSection({ usage, label }: { usage: SpendUsageView; label: (s: string) => string | undefined }) {
  if (usage.by_actor.length === 0) return null;
  const actorLabel = (sub: string) => {
    const kind = usage.principals.find((principal) => principal.sub === sub)?.kind;
    return label(sub) ?? (kind === "service" ? "Unnamed service" : "Unknown principal");
  };
  return (
    <SimpleTable
      title="Who acted"
      headers={[
        "Person charged",
        { label: "App", wide: true },
        { label: "Bucket", wide: true },
        { label: "Acted through", wide: true },
        { label: "Spent", money: true },
      ]}
    >
      {usage.by_actor.map((row) => (
        <TableRow key={`${row.app}|${row.budget_subject}|${row.bucket}|${row.principal_sub}|${row.currency}`}>
          <TableCell>
            <Identity
              name={ownerLabel(row, label)}
              narrow={[`${appLabel(row.app)} · ${bucketLabel(row.bucket)}`, `Acted through ${actorLabel(row.principal_sub)}`]}
            />
          </TableCell>
          <TableCell className="admin-wide-only">{appLabel(row.app)}</TableCell>
          <TableCell className="admin-wide-only">{bucketLabel(row.bucket)}</TableCell>
          <TableCell className="admin-wide-only">{actorLabel(row.principal_sub)}</TableCell>
          <TableCell className="as-ds-numeric">{formatUsd(row.amount)}</TableCell>
        </TableRow>
      ))}
    </SimpleTable>
  );
}

/** An override's Clear, which puts the platform default back for that person and bucket. */
function ClearOverride({
  policy,
  day,
  subject,
  bucket,
  name,
  label = "Clear override",
}: {
  policy: SpendPolicyView;
  day: string;
  subject: string;
  bucket: string;
  name: string;
  /** The visible words; the accessible name begins with them (WCAG 2.5.3) and names the bucket. */
  label?: string;
}) {
  return (
    <form method="post" action={SPEND_PAGE_ACTIONS.clear} className="admin-actions__form">
      <Revision revision={policy.revision} />
      <DayField day={day} />
      <input type="hidden" name="subject" value={subject} />
      <input type="hidden" name="bucket" value={bucket} />
      <Button kind="ghost" size="sm" type="submit" aria-label={`${label} for ${name} (${bucketLabel(bucket)})`}>
        {label}
      </Button>
    </form>
  );
}

/** The buckets a per-person table shows as columns, in the platform defaults' order, then any other a person holds. */
export function spendBuckets(policy: SpendPolicyView): string[] {
  const buckets = policy.defaults.map((row) => row.bucket);
  for (const user of policy.users) {
    for (const cap of user.effective) if (!buckets.includes(cap.bucket)) buckets.push(cap.bucket);
  }
  return buckets;
}

/** One person's limit in one bucket: the amount, whether it is their override, and the override's Clear beside it. */
function LimitCell({ policy, day, user, bucket }: { policy: SpendPolicyView; day: string; user: SpendPolicyView["users"][number]; bucket: string }) {
  const cap = user.effective.find((row) => row.bucket === bucket);
  if (cap === undefined) return <>—</>;
  const name = user.display_name ?? user.email;
  return (
    <div className="admin-money-cell">
      {/* A limit of nothing pauses spending, worded as Home words it. */}
      <span>{isZeroUsd(cap.amount) ? "Paused" : formatUsd(cap.amount)}</span>
      {cap.source === "override" ? (
        <>
          <span className="admin-person__detail">· override</span>
          <span className="admin-wide-only">
            <ClearOverride policy={policy} day={day} subject={user.subject} bucket={bucket} name={name} />
          </span>
        </>
      ) : null}
    </div>
  );
}

/**
 * One row per person, one limit column per bucket. A cell marks an override
 * and carries its Clear, the only source a Clear applies to; an unmarked
 * limit is the platform default.
 */
function PersonLimitsSection({ policy, day }: { policy: SpendPolicyView; day: string }) {
  if (policy.users.length === 0) {
    return (
      <EmptySection
        title="Limits by person"
        line={`No one has access to an Anthropic-connected app yet: a person appears here once they are granted access to ${spendAppsLabel()}, at the platform default until you set an override.`}
      />
    );
  }
  const buckets = spendBuckets(policy);
  return (
    <SimpleTable
      title="Limits by person"
      headers={["Person", ...buckets.map((bucket) => ({ label: bucketLabel(bucket), money: true }))]}
    >
      {policy.users.map((user) => (
        <TableRow key={user.subject}>
          <TableCell>
            {/* Below `md` an override's Clear sits under the person, naming its bucket, so the limit columns fit a phone. */}
            <Identity name={user.display_name ?? user.email} narrow={[]}>
              {user.effective.some((cap) => cap.source === "override" && buckets.includes(cap.bucket)) ? (
                <div className="admin-actions">
                  {user.effective
                    .filter((cap) => cap.source === "override")
                    .map((cap) => (
                      <ClearOverride
                        key={cap.bucket}
                        policy={policy}
                        day={day}
                        subject={user.subject}
                        bucket={cap.bucket}
                        name={user.display_name ?? user.email}
                        label={`Clear ${bucketLabel(cap.bucket)}`}
                      />
                    ))}
                </div>
              ) : undefined}
            </Identity>
          </TableCell>
          {buckets.map((bucket) => (
            <TableCell key={bucket} className="as-ds-numeric">
              <LimitCell policy={policy} day={day} user={user} bucket={bucket} />
            </TableCell>
          ))}
        </TableRow>
      ))}
    </SimpleTable>
  );
}

/** One person's override for one bucket; the person select maps each subject to its label (`DSN-07`). */
function OverrideForm({ policy, day }: { policy: SpendPolicyView; day: string }) {
  return (
    <SectionTile
      title="Set a person's override"
      description="An override replaces the platform default for one person and bucket, higher or lower. An override of 0 pauses their spending in that bucket."
    >
      <form method="post" action={SPEND_PAGE_ACTIONS.override}>
        <Revision revision={policy.revision} />
        <DayField day={day} />
        <Stack gap={5}>
          <Select id="override-subject" name="subject" size="sm" labelText="Person">
            {policy.users.map((user) => (
              <SelectItem key={user.subject} value={user.subject} text={user.display_name ?? user.email} />
            ))}
          </Select>
          <Select id="override-bucket" name="bucket" size="sm" labelText="Bucket">
            {policy.defaults.map((row) => (
              <SelectItem key={row.bucket} value={row.bucket} text={bucketLabel(row.bucket)} />
            ))}
          </Select>
          <TextInput
            id="override-amount"
            name="amount"
            size="sm"
            inputMode="decimal"
            labelText="Daily override, in dollars"
            required
          />
          <div>
            <Button kind="primary" size="sm" type="submit">
              Save override
            </Button>
          </div>
        </Stack>
      </form>
    </SectionTile>
  );
}

/**
 * The data sections present for this request, in reading order: the day's
 * usage first, as the question the page is opened for, then whether each app
 * has applied the limits, then the limits and the forms that change them.
 */
function sections(
  input: SpendPageInput,
  label: (s: string) => string | undefined,
): { key: string; node: ReactNode }[] {
  const out: { key: string; node: ReactNode }[] = [];
  const { policy, usage, day } = input;
  if (usage !== undefined) {
    out.push({ key: "by-app", node: <UsageByAppSection usage={usage} day={day} /> });
    if (usage.by_owner_bucket.length > 0) {
      out.push({ key: "by-owner", node: <OwnerSection usage={usage} policy={policy} label={label} /> });
    }
    if (usage.by_actor.length > 0) out.push({ key: "by-actor", node: <ActorSection usage={usage} label={label} /> });
  }
  if (policy !== undefined) {
    out.push({ key: "sync", node: <SyncSection policy={policy} /> });
    out.push({ key: "defaults", node: <DefaultsSection policy={policy} /> });
    out.push({ key: "default-form", node: <DefaultForm policy={policy} day={day} /> });
    out.push({ key: "limits", node: <PersonLimitsSection policy={policy} day={day} /> });
    if (policy.users.length > 0) out.push({ key: "override-form", node: <OverrideForm policy={policy} day={day} /> });
  }
  return out;
}

/** The page as one HTML document, inside the admin shell. */
export function spendPage(input: SpendPageInput, nav?: readonly AdminNavItem[]): string {
  const label = labelLookup(input);
  return adminDocument({
    nav,
    title: "Spend",
    active: "spend",
    children: (
      /*
       * Each section is its own full-span column: Carbon's grid tracks are
       * `minmax(0, 1fr)`, so a wide table scrolls inside its container on a
       * phone instead of widening the page. The row gap is Carbon's own grid
       * modifier. The title is the page's one h1; each form's heading sits in a
       * `Section`, so it renders as an h2.
       */
      <Grid className="cds--css-grid--with-row-gap">
        <Column sm={4} md={8} lg={16}>
          <Stack gap={5}>
            <Heading className="cds--type-heading-04">Spend</Heading>
            <p className="cds--type-body-01">
              Provider-reported spend by the platform&apos;s Anthropic-connected apps for one UTC day,
              beside the daily limits each app enforces.
            </p>
            {/* The day and its button on one line, the button on the field's baseline. */}
            <form method="get" action={SPEND_PAGE_PATH} className="admin-actions admin-actions--fields admin-day">
              <TextInput id="day" name="day" type="date" size="sm" labelText="Day (UTC)" defaultValue={input.day} />
              <Button kind="secondary" size="sm" type="submit">
                Show day
              </Button>
            </form>
            {input.notice === undefined ? null : noticeOf(input.notice, input.correlationId)}
          </Stack>
        </Column>
        {sections(input, label).map((section) => (
          <Column key={section.key} sm={4} md={8} lg={16}>
            {section.node}
          </Column>
        ))}
      </Grid>
    ),
  });
}
