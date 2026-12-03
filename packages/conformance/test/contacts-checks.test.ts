/**
 * The contacts checks (`CNT-02`, `CNT-04`, `CNT-06`, `CNT-10`): each passes a
 * well-formed fixture and fails one that breaks it, citing its rule; and this
 * repository's own packages reach `ChannelProvider.send` only in the contact
 * effects adapter.
 */
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  checkConsentNotAgentReachable,
  checkDispatchReach,
  checkContactKindsListed,
  checkDisclosureLabel,
} from "../src/index.js";
import type { ContactAgentDefinition, ContactKindView, ContactSnapshotRow } from "../src/index.js";
import { CONTACT_SEND_MODULES, readSourceTree } from "../src/source-reach.js";
import { expectCites } from "./corpus.js";

const ADAPTER = "packages/capability/src/contacts.ts";

describe("checkDispatchReach on a channel provider (CNT-06)", () => {
  const adapter = "export async function send(provider, request, key, options) {\n  return provider.send(request, key, options);\n}";

  it("passes a tree whose only channel send is the contact effects adapter", () => {
    const verdict = checkDispatchReach({ files: new Map([[ADAPTER, adapter], ["packages/capability/src/other.ts", "export const f = (mailer) => mailer.send();"]]) });
    expect(verdict.findings).toEqual([]);
    expect(verdict.ok).toBe(true);
  });

  it.each([
    ["a direct call on a channel", "export async function f(channel, r) {\n  await channel.send(r, 'k', { resolveAddress });\n}", 2],
    ["a provider by its type", 'import type { ChannelProvider } from "x";\nexport async function f(sms: ChannelProvider, r) {\n  await sms.send(r, "k", {});\n}', 3],
    ["send off a property", "export function f(deps) {\n  return deps.channelProvider.send;\n}", 2],
    ["send destructured", "export function f(deps) {\n  const { send } = deps.channel;\n  return send;\n}", 2],
    ["send by string key", 'export function f(channel_provider) {\n  return channel_provider["send"]({}, "k", {});\n}', 2],
  ])("fails %s outside the adapter, citing CNT-06", (_name, text, line) => {
    const verdict = checkDispatchReach({ files: new Map([[ADAPTER, adapter], ["apps/desk/src/capabilities/tenants.ts", text]]) });
    expect(verdict.ok).toBe(false);
    expect(verdict.findings).toHaveLength(1);
    expect(verdict.findings[0]).toMatchObject({ file: "apps/desk/src/capabilities/tenants.ts", line });
    expectCites(verdict.findings[0]?.message ?? "", "checkDispatchReach", ["CNT-06"]);
  });

  it("fails the adapter's own send in an app's tree, which allows none", () => {
    const verdict = checkDispatchReach({ files: new Map([["contacts.ts", "export const f = (channel) => channel.send();"]]), channels: [], prefix: "apps/desk/src/" });
    expect(verdict.findings.map((finding) => finding.file)).toEqual(["apps/desk/src/contacts.ts"]);
  });

  it("passes this repository's own packages", () => {
    const root = fileURLToPath(new URL("../../../", import.meta.url));
    const files = new Map<string, string>();
    for (const pkg of ["capability", "runtime-pg", "agent-runtime", "kernel", "kernel-fixture"]) {
      for (const [path, text] of readSourceTree(`${root}packages/${pkg}/src`)) files.set(`packages/${pkg}/src/${path}`, text);
    }
    expect(files.has(CONTACT_SEND_MODULES[0]!)).toBe(true);
    const verdict = checkDispatchReach({ files });
    expect(verdict.report).toContain("every ChannelProvider.send in the contact effects adapter");
    expect(verdict.ok).toBe(true);
  });
});

const staging: ContactSnapshotRow = { name: "stage_contact_message", side_effects: ["external", "write"], contact_kinds: ["repairs.visit_booked"] };
const consent: ContactSnapshotRow = { name: "record_consent", side_effects: ["write"], contact_kinds: null, agent_reachable: false };
const repairs: ContactAgentDefinition = { name: "tenant_repair", app: "desk", offered_capabilities: ["desk.stage_contact_message", "desk.read_contact_message_status"] };
const labelled: ContactKindView = {
  name: "repairs.visit_booked",
  renderers: { en: () => undefined, pl: () => undefined },
  disclosure_labels: { en: "Sent by an automated assistant for Acme", pl: "Wysłane przez automatycznego asystenta Acme" },
};

describe("checkContactKindsListed (CNT-02)", () => {
  it("passes a listed kind the app declares on an external write", () => {
    expect(checkContactKindsListed({ snapshot: [staging, consent], kinds: ["repairs.visit_booked"] }).ok).toBe(true);
  });

  it("fails a kind the app does not declare, and a lister without external or a write", () => {
    const undeclared = checkContactKindsListed({ snapshot: [staging], kinds: [] });
    expect(undeclared.findings.map((finding) => finding.subject)).toEqual(["stage_contact_message"]);
    expectCites(undeclared.findings[0]?.message ?? "", "checkContactKindsListed", ["CNT-02"]);
    const quiet = checkContactKindsListed({ snapshot: [{ ...staging, side_effects: ["read"] }], kinds: ["repairs.visit_booked"] });
    expect(quiet.findings).toHaveLength(2);
    expect(quiet.ok).toBe(false);
  });
});

describe("checkDisclosureLabel (CNT-10)", () => {
  it("passes a kind an agent reaches with a label for every locale, and ignores one no agent reaches", () => {
    expect(checkDisclosureLabel({ app: "desk", snapshot: [staging], kinds: [labelled], definitions: [repairs] }).ok).toBe(true);
    const unlabelled = { ...labelled, disclosure_labels: {} };
    expect(checkDisclosureLabel({ app: "desk", snapshot: [staging], kinds: [unlabelled], definitions: [] }).ok).toBe(true);
  });

  it("fails a kind an agent reaches that lacks a label for one of its locales, naming the locale and the agent", () => {
    const partial = { ...labelled, disclosure_labels: { en: "Sent by an automated assistant for Acme" } };
    const verdict = checkDisclosureLabel({ app: "desk", snapshot: [staging], kinds: [partial], definitions: [repairs] });
    expect(verdict.ok).toBe(false);
    expect(verdict.findings[0]?.message).toContain("for pl");
    expect(verdict.findings[0]?.message).toContain("desk.tenant_repair");
    expectCites(verdict.findings[0]?.message ?? "", "checkDisclosureLabel", ["CNT-10"]);
  });

  it("fails a reachable kind it was not handed, since its label cannot be read", () => {
    expect(checkDisclosureLabel({ app: "desk", snapshot: [staging], kinds: [], definitions: [repairs] }).ok).toBe(false);
  });
});

describe("checkConsentNotAgentReachable (CNT-04)", () => {
  it("passes when no agent definition offers record_consent and it declares agent_reachable: false", () => {
    expect(checkConsentNotAgentReachable({ app: "desk", definitions: [repairs], snapshot: [staging, consent] }).ok).toBe(true);
  });

  it("fails an agent definition offering record_consent, and a record_consent an agent can reach", () => {
    const offering = { ...repairs, offered_capabilities: [...repairs.offered_capabilities, "desk.record_consent"] };
    const verdict = checkConsentNotAgentReachable({ app: "desk", definitions: [offering], snapshot: [{ ...consent, agent_reachable: true }] });
    expect(verdict.findings).toHaveLength(2);
    expect(verdict.findings[0]?.message).toContain("desk.tenant_repair");
    expectCites(verdict.findings[0]?.message ?? "", "checkConsentNotAgentReachable", ["CNT-04"]);
  });
});
