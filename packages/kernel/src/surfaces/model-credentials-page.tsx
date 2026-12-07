/**
 * The model credentials page: each model provider credential the kernel may
 * rotate, when it was last rotated, when each app last read it, and a form
 * that writes a new value, inside the admin shell, server-rendered with zero
 * client JavaScript.
 *
 * - It renders what `list_model_credentials` returned and decides nothing:
 *   which credentials exist, their vendor console links and whether each app
 *   read the current value come from the kernel (`DSN-10`).
 * - A rotation is one same-origin form POST (`model-credentials-admin.ts`)
 *   holding the pasted value and a required confirmation box in the same form.
 *   The confirmation cannot be a page of its own, as the kill switch's are: a
 *   second page would have to carry the value back, and the value is never in
 *   any response.
 * - The value field is a password field the browser does not fill or keep. No
 *   answer holds a value, a refusal's included: the person pastes again.
 * - Creating and retiring a key happen in the vendor's console, which each
 *   credential links to when the composition names it.
 *
 * SECURITY (`SEC-07`): every value is a React child or attribute, so React
 * escapes it; no `dangerouslySetInnerHTML`, inline `<style>` or `<script>`.
 */

import {
  Button,
  Checkbox,
  Column,
  Grid,
  Heading,
  InlineNotification,
  Link,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableHeader,
  TableRow,
  TextInput,
} from "@carbon/react";
import { DiagnosticIdentifier, ScreenState } from "@yourfriendaaron/design-system";
import type { ReactNode } from "react";
import { appLabel } from "./admin-labels.js";
import { ADMIN_MODEL_CREDENTIALS_PATH, adminDocument } from "./admin-shell.js";
import type { AdminNavItem } from "./admin-shell.js";
import { EmptySection, SectionTile } from "./admin-section.js";
import { formatInstant } from "./spend-page.js";

/** The page's one path; the sign-in callback may return here. */
export const MODEL_CREDENTIALS_PAGE_PATH = ADMIN_MODEL_CREDENTIALS_PATH;

/** The change routes, one per action. */
export const MODEL_CREDENTIALS_PAGE_ACTIONS = {
  rotate: `${MODEL_CREDENTIALS_PAGE_PATH}/rotate`,
} as const;

/** The form's field names, which the route reads. */
export const MODEL_CREDENTIAL_FIELDS = { name: "name", value: "value", confirm: "confirm" } as const;

/** The confirmation box's value when ticked. */
export const MODEL_CREDENTIAL_CONFIRMED = "yes";

export const MODEL_CREDENTIALS_PAGE_OUTCOMES = ["rotate"] as const;

export type ModelCredentialsPageOutcome = (typeof MODEL_CREDENTIALS_PAGE_OUTCOMES)[number];

/** `list_model_credentials`'s output, as the page reads it. */
export interface ModelCredentialsView {
  credentials: {
    name: string;
    label: string;
    console_url: string | null;
    rotated_at: string | null;
    reads: { app: string; read_at: string; status: "current" | "stale" }[];
  }[];
  store_configured: boolean;
}

/** What a request produced beside the list: a confirmation, or a refusal mapped from the error's `code` (`ERR-03`). */
export type ModelCredentialsPageNotice =
  | { kind: "done"; outcome: ModelCredentialsPageOutcome }
  | { kind: "signedOut" }
  | { kind: "unknownCredential" }
  | { kind: "notConfirmed" }
  | { kind: "badValue" }
  | { kind: "unwritten" }
  | { kind: "frozen" }
  | { kind: "overLimit"; retryAfterSeconds: number }
  | { kind: "error" };

export interface ModelCredentialsPageInput {
  /** This request's correlation id (`ERR-02`), which an error state shows. */
  correlationId: string;
  listing?: ModelCredentialsView | undefined;
  notice?: ModelCredentialsPageNotice | undefined;
}

const DONE_COPY: Readonly<Record<ModelCredentialsPageOutcome, string>> = {
  rotate:
    "Rotated. Each app uses the new key on its next call after its short cache ends, and at once if the provider refuses the old key. Retire the old key in the provider's console once each app below shows it read the new one.",
};

function noticeOf(notice: ModelCredentialsPageNotice, correlationId: string): ReactNode {
  const error = (detail: string) => <ScreenState state={{ kind: "error", correlationId, detail }} />;
  switch (notice.kind) {
    case "done":
      return <InlineNotification kind="success" lowContrast hideCloseButton title="Done" subtitle={DONE_COPY[notice.outcome]} />;
    case "signedOut":
      return error("Sign in to continue: your session has ended. Sign in again, then paste the key again.");
    case "unknownCredential":
      return error("Nothing was rotated. That credential is not one this kernel can rotate. Reload the page and choose again.");
    case "notConfirmed":
      return error("Nothing was rotated. Tick the box to confirm that each app that reads this key should switch to the new one, then paste it again.");
    case "badValue":
      return error(
        "Nothing was rotated. That does not look like a key: paste the whole key, with no spaces or line breaks inside it, then try again.",
      );
    case "unwritten":
      return error(
        "Nothing was rotated, and each app keeps the key it has. The secret store did not take the new key, or the kernel could not confirm your access just now. Try again in a minute.",
      );
    case "frozen":
      return <ScreenState state={{ kind: "frozen" }} />;
    case "overLimit":
      return <ScreenState state={{ kind: "overLimit", retryAfterSeconds: notice.retryAfterSeconds }} />;
    case "error":
      return error("The page could not be completed. Reload it; if it keeps failing, give an operator the reference below.");
  }
}

function Hidden({ name, value }: { name: string; value: string }) {
  return <input type="hidden" name={name} value={value} />;
}

function ReadStatus({ status }: { status: "current" | "stale" }) {
  return <>{status === "current" ? "Using the current key" : "Still on the previous key"}</>;
}

function Reads({ credential }: { credential: ModelCredentialsView["credentials"][number] }) {
  const title = `Apps reading ${credential.label}`;
  if (credential.reads.length === 0) {
    return <EmptySection title={title} line="No app has read this key yet. An app reports here each time it reads the key." />;
  }
  return (
    <TableContainer title={title} description="When each app last read this key, and whether it read the newest one.">
      <Table size="md" useZebraStyles={false} aria-label={title}>
        <TableHead>
          <TableRow>
            <TableHeader>App</TableHeader>
            <TableHeader>Last read</TableHeader>
            <TableHeader className="admin-wide-only">Key</TableHeader>
          </TableRow>
        </TableHead>
        <TableBody>
          {credential.reads.map((read) => (
            <TableRow key={read.app}>
              <TableCell>
                <div className="admin-person">
                  <span className="admin-person__name">{appLabel(read.app)}</span>
                  <span className="admin-person__detail admin-narrow-only">
                    <ReadStatus status={read.status} />
                  </span>
                </div>
              </TableCell>
              <TableCell>
                <time dateTime={read.read_at}>{formatInstant(read.read_at)}</time>
              </TableCell>
              <TableCell className="admin-wide-only">
                <ReadStatus status={read.status} />
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </TableContainer>
  );
}

function Credential({ credential }: { credential: ModelCredentialsView["credentials"][number] }) {
  const field = `model-credential-${credential.name}`;
  return (
    <Stack gap={5}>
      <SectionTile
        title={credential.label}
        description={
          credential.rotated_at === null ? (
            "Not rotated from here yet."
          ) : (
            <>
              {"Last rotated "}
              <time dateTime={credential.rotated_at}>{formatInstant(credential.rotated_at)}</time>
            </>
          )
        }
        aside={
          credential.console_url === null ? undefined : (
            <Link href={credential.console_url} target="_blank" rel="noopener noreferrer">
              Open the provider&apos;s console
            </Link>
          )
        }
      >
        <DiagnosticIdentifier value={credential.name} config={{ label: "secret name", behaviour: { mode: "full" } }} />
        <form method="post" action={MODEL_CREDENTIALS_PAGE_ACTIONS.rotate} autoComplete="off">
          <Hidden name={MODEL_CREDENTIAL_FIELDS.name} value={credential.name} />
          <Stack gap={5}>
            <TextInput
              id={`${field}-value`}
              name={MODEL_CREDENTIAL_FIELDS.value}
              type="password"
              autoComplete="new-password"
              spellCheck={false}
              required
              labelText="New key"
              helperText="Create the key in the provider's console, then paste it here. It is written to the secret store and never shown again."
            />
            <Checkbox
              id={`${field}-confirm`}
              name={MODEL_CREDENTIAL_FIELDS.confirm}
              value={MODEL_CREDENTIAL_CONFIRMED}
              required
              labelText="Each app that reads this key switches to it. I will retire the old key in the provider's console once each app below shows it read the new one."
            />
            <div>
              <Button kind="danger" size="md" type="submit">
                {`Rotate ${credential.label}`}
              </Button>
            </div>
          </Stack>
        </form>
      </SectionTile>
      <Reads credential={credential} />
    </Stack>
  );
}

/** The page as one HTML document, inside the admin shell. */
export function modelCredentialsPage(input: ModelCredentialsPageInput, nav?: readonly AdminNavItem[]): string {
  const { listing } = input;
  const sections: { key: string; node: ReactNode }[] = [];
  if (listing !== undefined) {
    if (!listing.store_configured || listing.credentials.length === 0) {
      sections.push({
        key: "none",
        node: (
          <EmptySection
            title="Credentials"
            line={
              listing.store_configured
                ? "The secret store lists no key this kernel may rotate. Each app keeps the key its host gives it."
                : "No secret store is set up for this kernel, so no key can be rotated here. Each app keeps the key its host gives it."
            }
          />
        ),
      });
    } else {
      for (const credential of listing.credentials) sections.push({ key: credential.name, node: <Credential credential={credential} /> });
    }
    sections.push({
      key: "note",
      node: <p className="cds--type-helper-text-01">Each rotation is in the audit log under your name. The key itself is in no log.</p>,
    });
  }
  return adminDocument({
    nav,
    title: "Model credentials",
    active: "modelCredentials",
    children: (
      <Grid className="cds--css-grid--with-row-gap">
        <Column sm={4} md={8} lg={16}>
          <Stack gap={5}>
            <Heading className="cds--type-heading-04">Model credentials</Heading>
            <p className="cds--type-body-01">
              The keys your apps call their model providers with. Create a new key in the provider&apos;s console, paste it
              here, and retire the old key there once each app that reads it shows it read the new one. Times are UTC.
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
