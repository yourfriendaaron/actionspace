/**
 * The mandate signing page `sign_mandate` (as-8wp.3, `IDN-15a`),
 * server-rendered Carbon in the inbox page's layout with zero client
 * JavaScript, under the shared `consent` policy:
 *
 * - `draft`: the grantor's own draft, read from the grant's RFC 8785 bytes:
 *   who it covers, what each entry may do and within which bounds, the caps,
 *   what the agents read and may send out, how outward acts are held, how much
 *   the agents work, the window, how the grantor hears of acts, and the exact
 *   bytes signed. Every amount is exact: the person signs what they read.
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
import { appLabel } from "./admin-labels.js";
import { IconLinks } from "./icon-links.js";
import { KernelBrandBar } from "./kernel-header.js";
import { themeRootAttributes } from "./page-theme.js";
import { kernelSurfaces } from "./config.js";
import { microDecimal } from "./spend-page.js";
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
  return micro === undefined ? undefined : `${microDecimal(micro)} ${currency ?? ""}`.trim();
}

function counted(count: number, noun: string): string {
  return `${String(count)} ${noun}${count === 1 ? "" : "s"}`;
}

/** A length of time in its whole units: `600` is `10 minutes`. */
function duration(seconds: number): string {
  const parts = [
    counted(Math.floor(seconds / 86_400), "day"),
    counted(Math.floor((seconds % 86_400) / 3600), "hour"),
    counted(Math.floor((seconds % 3600) / 60), "minute"),
    counted(seconds % 60, "second"),
  ];
  return parts.filter((part) => !part.startsWith("0 ")).join(" ");
}

function spaced(name: string): string {
  return name.replaceAll("_", " ");
}

/** The kinds of record a mandate reads, one line per app: `note, shared note in Notes`. */
function readLines(types: readonly string[]): string[] {
  const byApp = new Map<string, string[]>();
  for (const type of types) {
    const [app = type, resource = ""] = type.split(".");
    byApp.set(app, [...(byApp.get(app) ?? []), spaced(resource)]);
  }
  return [...byApp].map(([app, resources]) => `${resources.join(", ")} in ${appLabel(app)}`);
}

function slotLine(slot: MandateGrant["releasable_slots"][number]): string {
  return `${readLines([slot.resource_type]).join("")}: ${spaced(slot.field)}`;
}

/** The assurance profile in the glossary's meaning. */
const ASSURANCE_LINE: Record<MandateGrant["assurance"], string> = {
  strict: "Strictly: an act that reaches outside goes only to targets already on record, with its details filled in from set fields",
  policy: "By rules: an act that reaches outside passes the rules and checks its app declares",
};

function capText(cap: MandateGrant["caps"][number]): string {
  const parts = [
    money(cap.currency, cap.amount_micro) === undefined ? undefined : `at most ${money(cap.currency, cap.amount_micro) as string} spent`,
    money(cap.currency, cap.exposure_micro) === undefined ? undefined : `at most ${money(cap.currency, cap.exposure_micro) as string} exposed`,
    cap.count === undefined ? undefined : `at most ${counted(cap.count, "act")}`,
  ].filter((part): part is string => part !== undefined);
  return `${parts.join(", ")} ${WINDOW_LABEL[cap.window] ?? cap.window}`;
}

function Lines({ lines }: { lines: readonly string[] }): ReactNode {
  return lines.map((line, index) => (
    <p className="cds--type-body-01" key={String(index)}>
      {line}
    </p>
  ));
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
  const limits = grant.task_limits;
  // A read needs its record's type and its data class both named.
  const reads = grant.read_set.resource_types.length > 0 && grant.read_set.data_classes.length > 0;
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
                  <p className="cds--type-body-01">{`At most ${counted(entry.frequency.count, "time")} ${WINDOW_LABEL[entry.frequency.window] ?? ""}`}</p>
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
          <Lines lines={grant.caps.map(capText)} />
        </Row>
      )}
      <Row label="What they may read">
        {reads ? (
          <Lines
            lines={[
              ...readLines(grant.read_set.resource_types),
              `Only what you may see yourself, and only information classed as ${grant.read_set.data_classes.join(" or ")}`,
            ]}
          />
        ) : (
          <Lines lines={["No records"]} />
        )}
      </Row>
      {grant.releasable_slots.length === 0 ? null : (
        <Row label="What they may send out">
          <Lines lines={grant.releasable_slots.map(slotLine)} />
        </Row>
      )}
      <Row label="How acts that reach outside are held">
        <Lines lines={[ASSURANCE_LINE[grant.assurance]]} />
      </Row>
      <Row label="How much they may work">
        <Lines
          lines={[
            `${counted(limits.max_concurrent_tasks, "task")} at once, ${counted(limits.max_tasks_per_day, "task")} a day`,
            `Each task stops after ${duration(limits.wall_clock_seconds)}, or after ${counted(limits.max_rounds_per_task, "round")} with the AI model`,
          ]}
        />
      </Row>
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
