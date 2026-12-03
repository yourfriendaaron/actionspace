/**
 * The mandate signing page `sign_mandate` (as-8wp.3, `IDN-15a`),
 * server-rendered Carbon in the inbox page's layout with zero client
 * JavaScript, under the shared `consent` policy:
 *
 * - `draft`: the grantor's own draft, read from the grant's RFC 8785 bytes:
 *   who it covers, what each entry may do and within which bounds, the caps,
 *   the window, how the grantor hears of acts, and the exact bytes signed.
 *   The Sign form asks the person to sign in again at their identity provider.
 * - `signed`: what happened, in words the person acts on (`DSN-15`).
 *
 * SECURITY (`SEC-07`, `SEC-08`): every value is a React child or attribute,
 * so React escapes it. The page shows what the bytes say, never anything the
 * app sent beside them; the hash the form carries is the hash of the bytes shown.
 */

import { Button, Column, Grid, Heading, InlineNotification, Link, Stack, Tag, Tile } from "@carbon/react";
import type { ReactNode } from "react";
import { renderToString } from "react-dom/server";
import type { MandateGrant } from "@yourfriendaaron/capability";
import { IconLinks } from "./icon-links.js";
import { KernelBrandBar } from "./kernel-header.js";
import { themeRootAttributes } from "./page-theme.js";
import { kernelSurfaces } from "./config.js";
import { INBOX_RETURN_PATH as INBOX_PATH } from "./protocol-shared.js";

export type MandateSignPageInput =
  | {
      kind: "draft";
      mandateId: string;
      /** The grant's RFC 8785 bytes, as text. */
      jcs: string;
      state: "draft" | "active" | "revoked" | "replaced" | "expired";
      /** Present while the draft can be signed. */
      sign?: { challengeId: string; grantSha256: string; expiresAt: Date };
    }
  | { kind: "signed"; definitionName: string; notAfter: Date }
  | { kind: "refused"; message: string; action: string }
  | { kind: "notFound" };

const DATE_FORMAT = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" });

function when(date: Date | string): string {
  return `${DATE_FORMAT.format(new Date(date))} UTC`;
}

const STATE_LABEL: Record<Extract<MandateSignPageInput, { kind: "draft" }>["state"], string> = {
  draft: "Waiting for your signature",
  active: "Signed",
  revoked: "Revoked",
  replaced: "Replaced",
  expired: "Ended",
};

const WINDOW_LABEL: Record<string, string> = {
  day: "per day",
  iso_week: "per week",
  utc_month: "per month",
  mandate_life: "over the mandate's life",
};

function money(currency: string | undefined, micro: number | undefined): string | undefined {
  return micro === undefined ? undefined : `${(micro / 1_000_000).toFixed(2)} ${currency ?? ""}`.trim();
}

function capText(cap: MandateGrant["caps"][number]): string {
  const parts = [
    money(cap.currency, cap.amount_micro) === undefined ? undefined : `at most ${money(cap.currency, cap.amount_micro) as string} spent`,
    money(cap.currency, cap.exposure_micro) === undefined ? undefined : `at most ${money(cap.currency, cap.exposure_micro) as string} exposed`,
    cap.count === undefined ? undefined : `at most ${String(cap.count)} acts`,
  ].filter((part): part is string => part !== undefined);
  return `${parts.join(", ")} ${WINDOW_LABEL[cap.window] ?? cap.window}`;
}

function Row({ label, children }: { label: string; children: ReactNode }): ReactNode {
  return (
    <Stack gap={2}>
      <Heading>{label}</Heading>
      {children}
    </Stack>
  );
}

/** What the signed bytes say, read from those bytes alone. */
function GrantDetail({ jcs }: { jcs: string }): ReactNode {
  const grant = JSON.parse(jcs) as MandateGrant;
  const agents = grant.agents.agent_ids.length;
  return (
    <Stack gap={5}>
      <Row label="Who it covers">
        <p className="cds--type-body-01">
          {grant.agents.fleet_name === undefined
            ? `One ${grant.agents.definition_name} agent`
            : `The fleet ${grant.agents.fleet_name}: ${String(agents)} ${grant.agents.definition_name} agents`}
        </p>
      </Row>
      <Row label="What they may do">
        <Stack gap={3}>
          {grant.entries.map((entry, index) => (
            <Tile key={`${entry.capability}-${String(index)}`}>
              <Stack gap={2}>
                <p className="cds--type-heading-compact-01">{entry.capability}</p>
                <p className="cds--type-body-01">{`Within: ${JSON.stringify(entry.bounds)}`}</p>
                {entry.per_act === undefined ? null : (
                  <p className="cds--type-body-01">{`At most ${money(entry.per_act.currency, entry.per_act.amount_micro) as string} each time`}</p>
                )}
                {entry.frequency === undefined ? null : (
                  <p className="cds--type-body-01">{`At most ${String(entry.frequency.count)} times ${WINDOW_LABEL[entry.frequency.window] ?? ""}`}</p>
                )}
                {entry.caps.map((cap, capIndex) => (
                  <p className="cds--type-body-01" key={String(capIndex)}>
                    {capText(cap)}
                  </p>
                ))}
                {entry.targets.length === 0 ? null : (
                  <p className="cds--type-body-01">{`Only on ${String(entry.targets.length)} named record(s), as they stood when drafted`}</p>
                )}
                {entry.mitigation.length === 0 ? null : (
                  <p className="cds--type-body-01">{`If stopped, it may clean up with: ${entry.mitigation.join(", ")}`}</p>
                )}
              </Stack>
            </Tile>
          ))}
        </Stack>
      </Row>
      {grant.caps.length === 0 ? null : (
        <Row label="Limits on everything together">
          {grant.caps.map((cap, index) => (
            <p className="cds--type-body-01" key={String(index)}>
              {capText(cap)}
            </p>
          ))}
        </Row>
      )}
      <Row label="When">
        <p className="cds--type-body-01">{`From ${when(grant.not_before)} until ${when(grant.not_after)}`}</p>
      </Row>
      <Row label="How you hear of it">
        <p className="cds--type-body-01">{grant.notification === "each_act" ? "After every act" : "One digest a day"}</p>
      </Row>
      <details>
        <summary className="cds--type-body-01">The exact grant you sign</summary>
        <pre className="cds--type-code-01">{jcs}</pre>
      </details>
    </Stack>
  );
}

function Body({ input }: { input: MandateSignPageInput }): ReactNode {
  switch (input.kind) {
    case "draft":
      return (
        <Stack gap={6}>
          <Heading>Sign a mandate</Heading>
          <Tag type={input.state === "draft" ? "blue" : "gray"}>{STATE_LABEL[input.state]}</Tag>
          <GrantDetail jcs={input.jcs} />
          {input.sign === undefined ? (
            <p className="cds--type-body-01">This mandate cannot be signed now. Ask for a new draft if it is still needed.</p>
          ) : (
            <Stack gap={5}>
              <p className="cds--type-body-01">
                {`Signing lets these agents act for you within these limits, without asking each time, until it ends or you revoke it. Sign by ${when(input.sign.expiresAt)}.`}
              </p>
              <p className="cds--type-body-01">To sign, you sign in again with your organisation's account.</p>
              <form method="post" action={`/mandates/${encodeURIComponent(input.mandateId)}/sign`}>
                <input type="hidden" name="challenge" value={input.sign.challengeId} />
                <input type="hidden" name="grant_sha256" value={input.sign.grantSha256} />
                <Button type="submit" kind="primary">
                  Sign
                </Button>
              </form>
            </Stack>
          )}
          <Link href={INBOX_PATH}>Back to your inbox</Link>
        </Stack>
      );
    case "signed":
      return (
        <Stack gap={6}>
          <Heading>Signed</Heading>
          <InlineNotification
            kind="success"
            lowContrast
            hideCloseButton
            title="Signed"
            subtitle={`Your mandate for ${input.definitionName} stands until ${when(input.notAfter)}. You can revoke it at any time.`}
          />
          <Link href={INBOX_PATH}>Back to your inbox</Link>
        </Stack>
      );
    case "refused":
      return (
        <Stack gap={6}>
          <Heading>Not signed</Heading>
          <InlineNotification kind="error" lowContrast hideCloseButton title={input.message} subtitle={input.action} />
          <Link href={INBOX_PATH}>Back to your inbox</Link>
        </Stack>
      );
    case "notFound":
      return (
        <Stack gap={6}>
          <Heading>No mandate to sign</Heading>
          <p className="cds--type-body-01">This mandate is not one waiting for your signature.</p>
          <Link href={INBOX_PATH}>Back to your inbox</Link>
        </Stack>
      );
  }
}

const TITLE: Record<MandateSignPageInput["kind"], string> = {
  draft: "Sign a mandate",
  signed: "Signed",
  refused: "Not signed",
  notFound: "No mandate to sign",
};

/** One signing page as an HTML document; React does not render the doctype. */
export function mandateSignPage(input: MandateSignPageInput): string {
  const page = (
    <html lang="en" {...themeRootAttributes()}>
      <head>
        <meta charSet="utf-8" />
        <meta name="robots" content="noindex, nofollow" />
        <meta name="viewport" content="width=device-width, initial-scale=1, interactive-widget=resizes-content" />
        <title>{`${TITLE[input.kind]} · ${kernelSurfaces().productName}`}</title>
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
