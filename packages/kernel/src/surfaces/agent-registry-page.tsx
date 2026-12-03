/**
 * The agent registry: every cloud agent with its app, people, state, pinned
 * version and spend today, a control that pauses every active agent after an
 * inline confirmation, and a resume for each agent a person paused, inside
 * the admin shell, server-rendered with zero client JavaScript.
 *
 * - It renders what `list_cloud_agents` returned and decides nothing: which
 *   agents run, which are paused and why, and what each spent come from the
 *   kernel (`DSN-10`).
 * - Pausing every agent is an outward act on every app the agents act in, so
 *   it asks first without a script (`design.md`): the button is a GET that
 *   renders the confirmation in place, naming how many agents it stops and
 *   asking why, and holding the POST. A resume asks the same way in its row,
 *   and resumes the one agent named, never every paused agent.
 * - An agent reads as its name, a person as their name or email, never a
 *   subject (`DSN-07`); the agent's id shows through `DiagnosticIdentifier`,
 *   the diagnostic form the audit log carries. An error's correlation id shows
 *   through `ScreenState` (`DSN-09`).
 * - The page is rendered whole per request, so it has no loading state.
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
import { ADMIN_AGENTS_PATH, adminDocument } from "./admin-shell.js";
import type { AdminNavItem } from "./admin-shell.js";
import { formatUsd } from "./spend-page.js";
import { EmptySection, SectionTile } from "./admin-section.js";

/** The page's one path; the sign-in callback may return here. */
export const AGENT_REGISTRY_PAGE_PATH = ADMIN_AGENTS_PATH;

/** The change routes, one per action. */
export const AGENT_REGISTRY_PAGE_ACTIONS = {
  pauseAll: `${AGENT_REGISTRY_PAGE_PATH}/pause-all`,
  resume: `${AGENT_REGISTRY_PAGE_PATH}/resume`,
} as const;

export type AgentRegistryPageAction = keyof typeof AGENT_REGISTRY_PAGE_ACTIONS;

/** What a completed change says: every active agent paused, or one resumed. */
export const AGENT_REGISTRY_PAGE_OUTCOMES = ["pauseAll", "resume"] as const;

export type AgentRegistryPageOutcome = (typeof AGENT_REGISTRY_PAGE_OUTCOMES)[number];

/** The `confirm` value that renders the pause-all confirmation. */
export const PAUSE_ALL_CONFIRM = "pause_all";

/** The longest reason a pause carries, as `pause_all_cloud_agents` takes it. */
export const PAUSE_REASON_MAX = 200;

/** `list_cloud_agents`'s output, as the page reads it. */
export interface AgentRegistryView {
  agents: {
    agent_id: string;
    name: string;
    app: string;
    sponsor_sub: string | null;
    maintainer_sub?: string | undefined;
    lifecycle: "draft" | "active" | "retired";
    paused: boolean;
    pause_reason?: "paused" | "sponsor_left" | undefined;
    version: string;
    definition_hash: string;
    spend_today: { currency: string; settled_micro: number }[];
  }[];
  people: { sub: string; label: string | null }[];
}

type RegistryAgent = AgentRegistryView["agents"][number];

/** What a request produced beside the list: a confirmation, or a refusal mapped from the error's `code` (`ERR-03`). */
export type AgentRegistryPageNotice =
  | { kind: "done"; outcome: AgentRegistryPageOutcome }
  | { kind: "denied" }
  | { kind: "signedOut" }
  /** The form could not be taken: pause-all asks again, a resume points at the page as it stands. */
  | { kind: "incomplete"; during: AgentRegistryPageAction }
  | { kind: "agentGone" }
  | { kind: "unsponsored" }
  | { kind: "frozen" }
  | { kind: "overLimit"; retryAfterSeconds: number }
  | { kind: "error" };

export interface AgentRegistryPageInput {
  /** This request's correlation id (`ERR-02`), which an error state shows. */
  correlationId: string;
  registry?: AgentRegistryView | undefined;
  notice?: AgentRegistryPageNotice | undefined;
  /** `pause_all` while the pause-all confirmation shows. */
  confirm?: string | undefined;
  /** The agent whose resume is being confirmed. */
  confirmResume?: string | undefined;
}

const DONE_COPY: Readonly<Record<AgentRegistryPageOutcome, string>> = {
  pauseAll:
    "Every active cloud agent is paused. None takes its next act until you resume it, and each pause is in the audit log with your reason.",
  resume: "Resumed. The cloud agent can act again from its next act.",
};

/** The longest agent id shown whole; a longer one keeps both ends. */
const ID_FULL_LENGTH = 40;
const ID_EDGE = 16;

function noticeOf(notice: AgentRegistryPageNotice, correlationId: string): ReactNode {
  const error = (detail: string) => <ScreenState state={{ kind: "error", correlationId, detail }} />;
  switch (notice.kind) {
    case "done":
      return <InlineNotification kind="success" lowContrast hideCloseButton title="Done" subtitle={DONE_COPY[notice.outcome]} />;
    case "denied":
      return (
        <ScreenState
          state={{ kind: "denied", detail: "The cloud agents are for kernel administrators. An administrator can see and pause them." }}
        />
      );
    case "signedOut":
      return error("Sign in to continue: your session has ended. Sign in again, then retry.");
    case "incomplete":
      return notice.during === "resume"
        ? error("Nothing was resumed. Reload the page and try again.")
        : error(`Nothing was paused. Say why in a few plain words, up to ${String(PAUSE_REASON_MAX)} characters, then confirm again.`);
    case "agentGone":
      return error("Nothing was resumed. That cloud agent is not one the kernel holds. Review the list below.");
    case "unsponsored":
      return error("Nothing was resumed. That agent's sponsor left, and it stays paused until a nominated sponsor accepts.");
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

/** Settled micro-units as money: dollars and cents for USD, else the amount beside its currency code. */
export function formatMicro(currency: string, micro: number): string {
  const whole = BigInt(Math.trunc(micro));
  const decimal = `${(whole / 1_000_000n).toString()}.${(whole % 1_000_000n).toString().padStart(6, "0")}`;
  const usd = formatUsd(decimal);
  return currency === "USD" ? usd : `${usd.slice(1)} ${currency}`;
}

/** An agent's state in the reader's words. */
function stateOf(agent: RegistryAgent): string {
  if (agent.lifecycle === "retired") return "Retired";
  if (agent.paused) return agent.pause_reason === "sponsor_left" ? "Paused: its sponsor left" : "Paused";
  return agent.lifecycle === "draft" ? "Draft" : "Active";
}

/** A person resumes a pause a person set; a departure's pause ends only when a nominee accepts. */
function resumable(agent: RegistryAgent): boolean {
  return agent.paused && agent.pause_reason === "paused" && agent.sponsor_sub !== null && agent.lifecycle !== "retired";
}

function PauseAll({ input, running }: { input: AgentRegistryPageInput; running: number }) {
  const title = "Pause every cloud agent";
  if (running === 0) {
    return <SectionTile title={title} description="No active cloud agent is running unpaused. Resume one from its row below." />;
  }
  const count = running === 1 ? "the 1 active cloud agent" : `all ${String(running)} active cloud agents`;
  if (input.confirm !== PAUSE_ALL_CONFIRM) {
    return (
      <SectionTile
        title={title}
        description="Stop the next act of every active cloud agent, in every app, at once. Agents already paused stay paused. Resume each agent from its row below."
      >
        <form method="get" action={AGENT_REGISTRY_PAGE_PATH}>
          <Hidden name="confirm" value={PAUSE_ALL_CONFIRM} />
          <Button kind="danger--tertiary" size="md" type="submit">
            Pause every cloud agent…
          </Button>
        </form>
      </SectionTile>
    );
  }
  return (
    <SectionTile title={title}>
      <div className="admin-confirm" role="group" aria-label="Confirm pausing every cloud agent">
        <form method="post" action={AGENT_REGISTRY_PAGE_ACTIONS.pauseAll}>
          <Stack gap={5}>
            <p className="cds--type-body-compact-01">
              {`Pause ${count}? None takes its next act until you resume it, one at a time. Your reason goes in the audit log beside each pause.`}
            </p>
            <TextInput
              id="pause-reason"
              name="reason"
              size="md"
              labelText="Why are you pausing them?"
              helperText={`Up to ${String(PAUSE_REASON_MAX)} characters, in plain words.`}
              maxLength={PAUSE_REASON_MAX}
              required
            />
            <div className="admin-actions">
              <Button kind="danger" size="md" type="submit">
                Pause every cloud agent
              </Button>
              <Button kind="ghost" size="md" href={AGENT_REGISTRY_PAGE_PATH}>
                Keep them running
              </Button>
            </div>
          </Stack>
        </form>
      </div>
    </SectionTile>
  );
}

function ResumeConfirmation({ agent }: { agent: RegistryAgent }) {
  return (
    <div className="admin-confirm" role="group" aria-label={`Confirm resuming ${agent.name}`}>
      <p className="cds--type-body-compact-01">{`Resume “${agent.name}”? It can act again from its next act.`}</p>
      <div className="admin-actions">
        <form method="post" action={AGENT_REGISTRY_PAGE_ACTIONS.resume} className="admin-actions__form">
          <Hidden name="id" value={agent.agent_id} />
          <Button kind="danger" size="sm" type="submit" aria-label={`Resume ${agent.name}`}>
            Resume
          </Button>
        </form>
        <Button kind="ghost" size="sm" href={AGENT_REGISTRY_PAGE_PATH}>
          Keep paused
        </Button>
      </div>
    </div>
  );
}

/** The first press of a resume: a GET that renders the page with the confirmation in this agent's row. */
function ResumeAsk({ agent }: { agent: RegistryAgent }) {
  if (!resumable(agent)) return null;
  return (
    <form method="get" action={AGENT_REGISTRY_PAGE_PATH} className="admin-actions__form">
      <Hidden name="confirm_resume" value={agent.agent_id} />
      <Button kind="ghost" size="sm" type="submit" aria-label={`Resume ${agent.name}…`}>
        Resume
      </Button>
    </form>
  );
}

function spendOf(agent: RegistryAgent): string {
  // No settled spend today is a spend of nothing: the ledger answers for every agent.
  if (agent.spend_today.length === 0) return formatUsd("0");
  return agent.spend_today.map((total) => formatMicro(total.currency, total.settled_micro)).join(", ");
}

function AgentTable({ input, registry }: { input: AgentRegistryPageInput; registry: AgentRegistryView }) {
  const title = "Every agent";
  const names = new Map(registry.people.map((person) => [person.sub, person.label]));
  const personOf = (sub: string | null | undefined, none: string) => {
    if (sub === null || sub === undefined) return none;
    return names.get(sub) ?? "A person the kernel no longer holds";
  };
  return (
    <TableContainer title={title} description="Every cloud agent the kernel holds, what it runs, and what it has spent today (UTC).">
      <Table size="md" useZebraStyles={false} aria-label={title}>
        <TableHead>
          <TableRow>
            <TableHeader>Agent</TableHeader>
            <TableHeader className="admin-wide-only">People</TableHeader>
            <TableHeader className="admin-wide-only">State</TableHeader>
            <TableHeader className="admin-wide-only">Version</TableHeader>
            <TableHeader className="admin-wide-only as-ds-numeric">Spent today</TableHeader>
            <TableHeader className="admin-wide-only">Actions</TableHeader>
          </TableRow>
        </TableHead>
        <TableBody>
          {registry.agents.map((agent) => {
            const confirming = resumable(agent) && input.confirmResume === agent.agent_id;
            const sponsor = `Sponsor: ${personOf(agent.sponsor_sub, "None until a nominee accepts")}`;
            const people = (
              <>
                {sponsor}
                <br />
                {`Maintainer: ${personOf(agent.maintainer_sub, "None")}`}
              </>
            );
            return (
              <TableRow key={agent.agent_id}>
                <TableCell>
                  <div className="admin-person">
                    <span className="admin-person__name">{agent.name}</span>
                    <span className="admin-person__detail">{appLabel(agent.app)}</span>
                    <span className="admin-person__detail admin-narrow-only">{stateOf(agent)}</span>
                    <span className="admin-person__detail admin-narrow-only">{sponsor}</span>
                    <span className="admin-person__detail admin-narrow-only">{`Spent today: ${spendOf(agent)}`}</span>
                    <div className="admin-person__id">
                      <DiagnosticIdentifier
                        value={agent.agent_id}
                        config={{
                          label: "agent id",
                          behaviour: agent.agent_id.length <= ID_FULL_LENGTH ? { mode: "full" } : { mode: "elided", edge: ID_EDGE },
                        }}
                      />
                    </div>
                  </div>
                  {confirming ? (
                    <ResumeConfirmation agent={agent} />
                  ) : (
                    <div className="admin-narrow-only">
                      <ResumeAsk agent={agent} />
                    </div>
                  )}
                </TableCell>
                <TableCell className="admin-wide-only">{people}</TableCell>
                <TableCell className="admin-wide-only">{stateOf(agent)}</TableCell>
                <TableCell className="admin-wide-only">{agent.version}</TableCell>
                <TableCell className="admin-wide-only as-ds-numeric">{spendOf(agent)}</TableCell>
                <TableCell className="admin-wide-only">{confirming ? null : <ResumeAsk agent={agent} />}</TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </TableContainer>
  );
}

/** The page as one HTML document, inside the admin shell. */
export function agentRegistryPage(input: AgentRegistryPageInput, nav?: readonly AdminNavItem[]): string {
  const { registry } = input;
  const sections: { key: string; node: ReactNode }[] = [];
  if (registry !== undefined) {
    if (registry.agents.length === 0) {
      sections.push({
        key: "empty",
        node: (
          <EmptySection
            title="Every agent"
            line="No cloud agents yet: an app registers its agent definitions at deploy, and an administrator creates each agent."
          />
        ),
      });
    } else {
      const running = registry.agents.filter((agent) => agent.lifecycle === "active" && !agent.paused).length;
      sections.push({ key: "pause", node: <PauseAll input={input} running={running} /> });
      sections.push({ key: "agents", node: <AgentTable input={input} registry={registry} /> });
      sections.push({
        key: "note",
        node: (
          <p className="cds--type-helper-text-01">
            Each pause and resume is in the audit log under your name. A paused agent keeps its tokens; it is stopped at its
            next act.
          </p>
        ),
      });
    }
  }
  return adminDocument({
    nav,
    title: "Cloud agents",
    active: "agents",
    children: (
      /* Each section is its own full-span column, so a wide table scrolls inside its container on a phone. */
      <Grid className="cds--css-grid--with-row-gap">
        <Column sm={4} md={8} lg={16}>
          <Stack gap={5}>
            <Heading className="cds--type-heading-04">Cloud agents</Heading>
            <p className="cds--type-body-01">
              The cloud agents acting for people across the apps: who sponsors each, what it runs and what it spent today. Stop
              them all at once when something goes wrong.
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
