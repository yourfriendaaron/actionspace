/**
 * The contacts domain's declaration checks (`CNT-02`, `CNT-04`, `CNT-10`),
 * read from an app's registry snapshot, its declared contact message kinds
 * and its agent definitions. Plain shapes, so the pack imports nothing of
 * `@yourfriendaaron/capability`:
 *
 * - `checkContactKindsListed`: every kind a capability lists is one the app
 *   declares, and a capability listing kinds declares `external` and a
 *   write, so its unit holds the row (`CNT-02a`, `CAP-08`).
 * - `checkDisclosureLabel`: a kind reachable by a cloud agent, listed in the
 *   `contact_kinds` of a capability an agent definition offers, declares a
 *   label for every locale it renders (`CNT-10`).
 * - `checkConsentNotAgentReachable`: no agent definition offers
 *   `record_consent`, and the snapshot declares it `agent_reachable: false`
 *   (`CNT-04`).
 *
 * Out of reach: a kind a handler stages and its descriptor does not list,
 * which the pipeline refuses at step 5 and `contacts.test.ts` drives; the
 * label's wording, which a jurisdiction may prescribe.
 */

import type { AppView, Check, RepositoryAgentDefinition, RuleFinding } from "./check.js";
import { describedRows, undescribedRows } from "./check.js";
import { cite } from "./cite.js";
import { snapshotAgents } from "./derived-erasure.js";

/** The fields of a snapshot row the checks read. */
export interface ContactSnapshotRow {
  readonly name: string;
  readonly side_effects: readonly string[];
  readonly contact_kinds?: readonly string[] | null;
  readonly agent_reachable?: boolean;
}

/** The fields of a contact message kind the checks read: its name, the locales it renders and its labels. */
export interface ContactKindView {
  readonly name: string;
  readonly renderers: Readonly<Record<string, unknown>>;
  readonly disclosure_labels?: Readonly<Record<string, string>>;
}

/** The fields of an agent definition the checks read. */
export interface ContactAgentDefinition {
  readonly name: string;
  readonly app: string;
  /** Qualified `<app>.<capability>`. */
  readonly offered_capabilities: readonly string[];
}

export interface ContactCheckFinding {
  readonly subject: string;
  /** The rule the finding breaks. */
  readonly rules: string[];
  readonly message: string;
}

export interface ContactCheckVerdict {
  readonly ok: boolean;
  readonly findings: ContactCheckFinding[];
  readonly report: string;
}

/** The capability that records consent (`CNT-04`). */
export const CONSENT_CAPABILITY_NAME = "record_consent";

function verdict(findings: ContactCheckFinding[], clean: string): ContactCheckVerdict {
  return {
    ok: findings.length === 0,
    findings,
    report: findings.length === 0 ? clean : findings.map((finding) => `- ${finding.message}`).join("\n"),
  };
}

/** `CNT-02a`, `CAP-08`. */
export function checkContactKindsListed(args: {
  readonly snapshot: readonly ContactSnapshotRow[];
  /** The names of every contact message kind the app declares. */
  readonly kinds: readonly string[];
}): ContactCheckVerdict {
  const declared = new Set(args.kinds);
  const findings: ContactCheckFinding[] = [];
  for (const row of args.snapshot) {
    const listed = row.contact_kinds ?? [];
    if (listed.length === 0) continue;
    for (const kind of listed) {
      if (!declared.has(kind)) {
        findings.push({
          subject: row.name,
          rules: ["CNT-02"],
          message: `${row.name} lists the contact message kind ${kind}, which the app does not declare with defineContactKind, so no renderer, consent purpose or label stands behind it (${cite("CNT-02")}).`,
        });
      }
    }
    if (!row.side_effects.includes("external")) {
      findings.push({
        subject: row.name,
        rules: ["CNT-02"],
        message: `${row.name} lists contact message kinds and does not declare external: a contact message is work set in motion (${cite("CNT-02")}, ${cite("CAP-08")}).`,
      });
    }
    if (!row.side_effects.includes("write") && !row.side_effects.includes("destructive")) {
      findings.push({
        subject: row.name,
        rules: ["CNT-02"],
        message: `${row.name} lists contact message kinds and declares no write, so its unit cannot hold the message row (${cite("CNT-02")}).`,
      });
    }
  }
  return verdict(findings, `Every listed contact message kind is declared, and every capability listing one declares external and a write (${cite("CNT-02")}).`);
}

/** The capability names any agent definition of `app` offers, unqualified. */
function offeredBy(definitions: readonly ContactAgentDefinition[], app: string): Map<string, string[]> {
  const offered = new Map<string, string[]>();
  for (const definition of definitions) {
    for (const qualified of definition.offered_capabilities) {
      const dot = qualified.indexOf(".");
      if (dot === -1 || qualified.slice(0, dot) !== app) continue;
      const name = qualified.slice(dot + 1);
      offered.set(name, [...(offered.get(name) ?? []), `${definition.app}.${definition.name}`]);
    }
  }
  return offered;
}

/** `CNT-10`. */
export function checkDisclosureLabel(args: {
  readonly app: string;
  readonly snapshot: readonly ContactSnapshotRow[];
  readonly kinds: readonly ContactKindView[];
  readonly definitions: readonly ContactAgentDefinition[];
}): ContactCheckVerdict {
  const offered = offeredBy(args.definitions, args.app);
  const kinds = new Map(args.kinds.map((kind) => [kind.name, kind]));
  const reachable = new Map<string, string>();
  for (const row of args.snapshot) {
    const agents = offered.get(row.name);
    if (agents === undefined) continue;
    for (const kind of row.contact_kinds ?? []) if (!reachable.has(kind)) reachable.set(kind, `${row.name} (offered to ${agents.join(", ")})`);
  }
  const findings: ContactCheckFinding[] = [];
  for (const [name, via] of [...reachable].sort(([a], [b]) => a.localeCompare(b))) {
    const kind = kinds.get(name);
    if (kind === undefined) {
      findings.push({ subject: name, rules: ["CNT-10"], message: `${name} is reachable by a cloud agent through ${via}, and no declared kind of that name was handed in, so its label cannot be read (${cite("CNT-10")}).` });
      continue;
    }
    const missing = Object.keys(kind.renderers)
      .sort()
      .filter((locale) => {
        const label = kind.disclosure_labels?.[locale];
        return typeof label !== "string" || label.trim() === "";
      });
    if (missing.length > 0) {
      findings.push({
        subject: name,
        rules: ["CNT-10"],
        message: `${name} is reachable by a cloud agent through ${via} and declares no disclosure label for ${missing.join(", ")}, so a contact reading it there is not told an automated agent wrote it (${cite("CNT-10")}).`,
      });
    }
  }
  return verdict(findings, `Every contact message kind a cloud agent reaches carries a disclosure label in each locale it renders (${cite("CNT-10")}).`);
}

/** `CNT-04`. */
export function checkConsentNotAgentReachable(args: {
  readonly app: string;
  readonly definitions: readonly ContactAgentDefinition[];
  /** The app's snapshot; where it registers `record_consent`, that row must declare `agent_reachable: false`. */
  readonly snapshot?: readonly ContactSnapshotRow[];
  /** Default `[CONSENT_CAPABILITY_NAME]`. */
  readonly consent_capabilities?: readonly string[];
}): ContactCheckVerdict {
  const consent = new Set(args.consent_capabilities ?? [CONSENT_CAPABILITY_NAME]);
  const offered = offeredBy(args.definitions, args.app);
  const findings: ContactCheckFinding[] = [];
  for (const name of [...consent].sort()) {
    const agents = offered.get(name);
    if (agents !== undefined) {
      findings.push({
        subject: name,
        rules: ["CNT-04"],
        message: `${agents.join(", ")} offers ${args.app}.${name}, so a cloud agent could record a contact's consent; consent is a person's record (${cite("CNT-04")}).`,
      });
    }
    const row = args.snapshot?.find((candidate) => candidate.name === name);
    if (row !== undefined && row.agent_reachable !== false) {
      findings.push({ subject: name, rules: ["CNT-04"], message: `${name} records consent and does not declare agent_reachable: false (${cite("CNT-04")}).` });
    }
  }
  return verdict(findings, `No agent definition offers a capability that records consent (${cite("CNT-04")}).`);
}

/** What the contact checks read of an app's options. */
interface ContactOwn {
  agentDefinitions?: readonly RepositoryAgentDefinition[];
  contactKinds?: readonly ContactKindView[];
}

/** What the contact checks read of the repository's: every app's agent definitions. */
interface ContactOptions {
  apps?: Readonly<Record<string, { agentDefinitions?: readonly RepositoryAgentDefinition[] }>>;
}

/** The snapshot's rows as the contact checks read them. */
const contactRows = (rows: readonly Record<string, unknown>[]): ContactSnapshotRow[] => describedRows(rows) as unknown as ContactSnapshotRow[];

/** Every agent definition the options hand in, across the apps: an agent may be offered another app's capability. */
function handedDefinitions(options: ContactOptions): RepositoryAgentDefinition[] {
  return Object.values(options.apps ?? {}).flatMap((own) => own.agentDefinitions ?? []);
}

/** Where the snapshot shows an agent definition and the app hands in none, the finding that says what cannot be read. */
function definitionsOwed(app: AppView<ContactOwn>, holds: string, unread: string, rule: string): RuleFinding[] {
  if (app.own.agentDefinitions !== undefined || app.rows === undefined || snapshotAgents(app.rows).length === 0) return [];
  return [
    {
      rules: [rule],
      message: `${app.path}/capability-snapshot.json shows agent definitions and ${holds}, and apps.${app.name}.agentDefinitions hands in none, so ${unread}; hand in every agent definition the app exports (${cite(rule)}).`,
    },
  ];
}

export const contactKindsListedCheck: Check<ContactOwn> = {
  name: "checkContactKindsListed",
  enforces: ["CNT-02"],
  description:
    "Every contact message kind a capability lists in contact_kinds is one the app declares (its contactKinds where handed in), and a capability listing one declares external and a write (packages/conformance/test/contacts-checks.test.ts).",
  run: (app) => {
    if (app.rows === undefined) return [];
    const snapshot = contactRows(app.rows);
    const kinds = app.own.contactKinds?.map((kind) => kind.name) ?? snapshot.flatMap((row) => row.contact_kinds ?? []);
    return [...undescribedRows(app, "CNT-02"), ...checkContactKindsListed({ snapshot, kinds }).findings];
  },
};

export const disclosureLabelCheck: Check<ContactOwn, ContactOptions> = {
  name: "checkDisclosureLabel",
  enforces: ["CNT-10"],
  description:
    "A contact message kind listed by a capability an agent definition offers declares a disclosure label for every locale it renders; an app whose snapshot shows agent definitions and lists a kind hands in its agentDefinitions and contactKinds (packages/conformance/test/contacts-checks.test.ts).",
  run: (app) => {
    if (app.rows === undefined) return [];
    const snapshot = contactRows(app.rows);
    const undescribed = undescribedRows(app, "CNT-10");
    if (!snapshot.some((row) => (row.contact_kinds ?? []).length > 0)) return undescribed;
    const owed = definitionsOwed(app, "lists contact message kinds", "no kind a cloud agent reaches is held to its disclosure label", "CNT-10");
    const definitions = handedDefinitions(app.options);
    return [...undescribed, ...owed, ...checkDisclosureLabel({ app: app.name, snapshot, kinds: app.own.contactKinds ?? [], definitions }).findings];
  },
};

export const consentNotAgentReachableCheck: Check<ContactOwn, ContactOptions> = {
  name: "checkConsentNotAgentReachable",
  enforces: ["CNT-04"],
  description:
    "No agent definition offers record_consent, and the snapshot declares it agent_reachable: false; an app whose snapshot shows agent definitions and registers record_consent hands in its agentDefinitions (packages/conformance/test/contacts-checks.test.ts).",
  run: (app) => {
    if (app.rows === undefined) return [];
    const snapshot = contactRows(app.rows);
    const undescribed = undescribedRows(app, "CNT-04");
    if (!snapshot.some((row) => row.name === CONSENT_CAPABILITY_NAME)) return undescribed;
    const owed = definitionsOwed(app, `registers ${CONSENT_CAPABILITY_NAME}`, "nothing reads whether a cloud agent is offered it", "CNT-04");
    return [...undescribed, ...owed, ...checkConsentNotAgentReachable({ app: app.name, snapshot, definitions: handedDefinitions(app.options) }).findings];
  },
};
