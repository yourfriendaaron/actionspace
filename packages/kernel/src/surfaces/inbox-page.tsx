/**
 * The kernel's inbox pages (as-fsy.6), server-rendered Carbon in the consent
 * page's layout with zero client JavaScript, under the shared `consent`
 * policy:
 *
 * - `list`: the signed-in person's items, newest first.
 * - `item`: one item. An open staged act shows the change as the app
 *   rendered it and two forms: Confirm, which asks the person to sign in
 *   again at their identity provider, and Decline. A handoff shows what the
 *   task asked, collected and found, why it stopped and the recommended step.
 * - `result`: what happened, in words the person acts on (`DSN-15`).
 *
 * SECURITY (`SEC-07`, `SEC-08`): every value is a React child or attribute,
 * so React escapes it; the app's rendered change and handoff text are shown
 * as text and never as markup. No machine identifier is shown as text
 * (`DSN-07`): the item id and challenge ride only in form fields and paths.
 */

import { Button, Column, Grid, Heading, InlineNotification, Link, Stack, Tag, Tile } from "@carbon/react";
import type { ReactNode } from "react";
import { renderToString } from "react-dom/server";
import type { HandoffRecord } from "@yourfriendaaron/capability";
import type { InboxPageItem } from "../protocol/inbox-confirmation.js";
import { IconLinks } from "./icon-links.js";
import { KernelBrandBar } from "./kernel-header.js";
import { themeRootAttributes } from "./page-theme.js";
import { kernelSurfaces } from "./config.js";
import { INBOX_RETURN_PATH as INBOX_PATH } from "./protocol-shared.js";

export { INBOX_PATH };

export type { InboxPageItem };

export type InboxResult = "confirmed" | "declined";

export type InboxPageInput =
  | { kind: "list"; items: readonly InboxPageItem[] }
  | {
      kind: "item";
      item: InboxPageItem;
      /** The open staged act's challenge and the hash its forms carry; absent when nothing can be decided. */
      decide?: { challengeId: string; payloadHash: string };
    }
  | { kind: "result"; result: InboxResult; appLabel: string }
  | { kind: "refused"; message: string; action: string }
  | { kind: "notFound" };

const KIND_LABEL: Record<InboxPageItem["kind"], string> = {
  staged_act: "Change to confirm",
  handoff: "Handed to you",
  question: "Question",
  held_effect: "Held change",
  mandate_review: "Mandate to review",
  mandate_digest: "Mandate digest",
  reconcile_unresolved: "Unsettled change",
  undelivered_message: "Message not delivered",
  unmatched_inbound: "Message from an unknown sender",
  payment_outcome_overdue: "Payment outcome overdue",
};

const STATUS_LABEL: Record<InboxPageItem["status"], string> = {
  open: "Waiting for you",
  confirmed: "Confirmed",
  refused: "Declined",
  lapsed: "Lapsed",
};

const RESULT_COPY: Record<InboxResult, { title: string; body: (app: string) => string }> = {
  confirmed: {
    title: "Confirmed",
    body: (app) => `The change goes ahead in ${app}.`,
  },
  declined: {
    title: "Declined",
    body: (app) => `The change will not be made in ${app}.`,
  },
};

const DATE_FORMAT = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" });

function when(date: Date): string {
  return `${DATE_FORMAT.format(date)} UTC`;
}

/**
 * When the person has until: the item's deadline, or the staged act's lapse
 * when the 24-hour challenge ends sooner (`INBOX_TIMING.challenge_seconds`).
 */
function decideBy(item: InboxPageItem): Date {
  return item.lapsesAt !== undefined && item.lapsesAt.getTime() < item.deadline.getTime() ? item.lapsesAt : item.deadline;
}

/** The kinds that point at an app's own row and carry nothing to decide, a contact message (`CNT-06`, `CNT-08`) or an overdue payment outcome (`CONN-22d`), show no decide-by line. */
const POINTER_KINDS: ReadonlySet<InboxPageItem["kind"]> = new Set(["undelivered_message", "unmatched_inbound", "payment_outcome_overdue"]);

function HandoffDetail({ handoff }: { handoff: HandoffRecord }): ReactNode {
  const rows: [string, string][] = [
    ["What was asked", handoff.ask],
    ["What was collected", handoff.collected],
    ["What was found", handoff.found],
    ["Why it stopped", handoff.why_stopped],
    ["Recommended next step", handoff.recommended_step],
  ];
  return (
    <Stack gap={5}>
      {rows.map(([label, value]) => (
        <Stack gap={2} key={label}>
          <Heading>{label}</Heading>
          <p className="cds--type-body-01">{value}</p>
        </Stack>
      ))}
    </Stack>
  );
}

function Body({ input }: { input: InboxPageInput }): ReactNode {
  switch (input.kind) {
    case "list":
      return (
        <Stack gap={6}>
          <Heading>Inbox</Heading>
          {input.items.length === 0 ? (
            <p className="cds--type-body-01">Nothing is waiting for you.</p>
          ) : (
            <Stack gap={4}>
              {input.items.map((item) => (
                <Tile key={item.id}>
                  <Stack gap={3}>
                    <p className="cds--type-heading-compact-01">{`${KIND_LABEL[item.kind]} in ${item.appLabel}`}</p>
                    <Tag type={item.status === "open" ? "blue" : "gray"}>{STATUS_LABEL[item.status]}</Tag>
                    <p className="cds--type-body-01">{item.rendered}</p>
                    {item.status === "open" && !POINTER_KINDS.has(item.kind) ? (
                      <p className="cds--type-helper-text-01">{`Decide by ${when(decideBy(item))}`}</p>
                    ) : null}
                    <Link href={`${INBOX_PATH}/${encodeURIComponent(item.id)}`}>Open</Link>
                  </Stack>
                </Tile>
              ))}
            </Stack>
          )}
        </Stack>
      );
    case "item": {
      const { item, decide } = input;
      return (
        <Stack gap={6}>
          <Heading>{`${KIND_LABEL[item.kind]} in ${item.appLabel}`}</Heading>
          <Tag type={item.status === "open" ? "blue" : "gray"}>{STATUS_LABEL[item.status]}</Tag>
          <Tile>
            <p className="cds--type-body-01">{item.rendered}</p>
          </Tile>
          {item.handoff !== undefined && item.kind !== "staged_act" ? <HandoffDetail handoff={item.handoff} /> : null}
          {decide === undefined ? null : (
            <Stack gap={5}>
              <p className="cds--type-body-01">
                {`If you do nothing by ${when(decideBy(item))}, the change lapses and the task comes back to a person with what it found.`}
              </p>
              <p className="cds--type-body-01">To confirm, you sign in again with your organisation's account.</p>
              <form method="post" action={`${INBOX_PATH}/${encodeURIComponent(item.id)}/confirm`}>
                <input type="hidden" name="challenge" value={decide.challengeId} />
                <input type="hidden" name="payload_hash" value={decide.payloadHash} />
                <Button type="submit" kind="primary">
                  Confirm
                </Button>
              </form>
              <form method="post" action={`${INBOX_PATH}/${encodeURIComponent(item.id)}/decline`}>
                <input type="hidden" name="challenge" value={decide.challengeId} />
                <input type="hidden" name="payload_hash" value={decide.payloadHash} />
                <Button type="submit" kind="secondary">
                  Decline
                </Button>
              </form>
            </Stack>
          )}
          <Link href={INBOX_PATH}>Back to your inbox</Link>
        </Stack>
      );
    }
    case "result": {
      const copy = RESULT_COPY[input.result];
      return (
        <Stack gap={6}>
          <Heading>{copy.title}</Heading>
          <InlineNotification kind="success" lowContrast hideCloseButton title={copy.title} subtitle={copy.body(input.appLabel)} />
          <Link href={INBOX_PATH}>Back to your inbox</Link>
        </Stack>
      );
    }
    case "refused":
      return (
        <Stack gap={6}>
          <Heading>Not confirmed</Heading>
          <InlineNotification kind="error" lowContrast hideCloseButton title={input.message} subtitle={input.action} />
          <Link href={INBOX_PATH}>Back to your inbox</Link>
        </Stack>
      );
    case "notFound":
      return (
        <Stack gap={6}>
          <Heading>Not in your inbox</Heading>
          <p className="cds--type-body-01">This item is not one addressed to you.</p>
          <Link href={INBOX_PATH}>Back to your inbox</Link>
        </Stack>
      );
  }
}

function titleOf(input: InboxPageInput): string {
  switch (input.kind) {
    case "list":
      return "Inbox";
    case "item":
      return KIND_LABEL[input.item.kind];
    case "result":
      return RESULT_COPY[input.result].title;
    case "refused":
      return "Not confirmed";
    case "notFound":
      return "Not in your inbox";
  }
}

/** One inbox page as an HTML document; React does not render the doctype. */
export function inboxPage(input: InboxPageInput): string {
  const page = (
    <html lang="en" {...themeRootAttributes()}>
      <head>
        <meta charSet="utf-8" />
        <meta name="robots" content="noindex, nofollow" />
        <meta name="viewport" content="width=device-width, initial-scale=1, interactive-widget=resizes-content" />
        <title>{`${titleOf(input)} · ${kernelSurfaces().productName}`}</title>
        <IconLinks />
        <link rel="stylesheet" href="/consent.css" />
        <link rel="stylesheet" href="/admin.css" />
      </head>
      <body className="cds--layer-one">
        <KernelBrandBar />
        <main className="cds--content">
          <Grid>
            <Column sm={4} md={{ span: 6, offset: 1 }} lg={{ span: 8, offset: 4 }}>
              <Body input={input} />
            </Column>
          </Grid>
        </main>
      </body>
    </html>
  );
  return `<!doctype html>\n${renderToString(page)}`;
}
