import { describe, expect, it } from "vitest";
import { addendumGrants, checkAutomaticGrantAddenda } from "../src/automatic-grants.js";
import { repositoryTree } from "../src/repository-tree.js";
import { expectCites } from "./corpus.js";

const KERNEL = { "apps/kernel/app.json": JSON.stringify({ name: "kernel", kind: "kernel" }) };
const GRANT = {
  app: "crm",
  role: "crm.user",
  on: "first_sign_in",
  email_domains: ["acme.com", "acme.co.uk"],
  reason: "Acme's staff use the CRM.",
  decided_in: "docs/adr/0042-acme-crm.md",
};
const LINE = "- role: `crm.user`; domains: `acme.co.uk`, `acme.com`; decided in: `docs/adr/0042-acme-crm.md`";
const addendum = (body: string): string => `# CRM security\n\n## Threat model\n\nText.\n\n## Automatic grants\n\n${body}\n\n## Other\n\nMore.\n`;

function run(files: Record<string, string>, automaticGrants: readonly unknown[] | undefined) {
  const tree = repositoryTree({ ...KERNEL, ...files });
  const apps = [...new Set(Object.keys({ ...KERNEL, ...files }).map((path) => path.split("/")[1] ?? ""))];
  return checkAutomaticGrantAddenda({ tree, apps, automaticGrants });
}

const messages = (verdict: ReturnType<typeof run>): string[] => verdict.findings.map((finding) => finding.message);

describe("checkAutomaticGrantAddenda (AUTHZ-14)", () => {
  it("passes a declaration its app's SECURITY.md names with the same domains, as a set, and decided in", () => {
    expect(run({ "apps/crm/SECURITY.md": addendum(LINE) }, [GRANT]).findings).toEqual([]);
  });

  it("passes grant-only: None declared., no section, or no SECURITY.md, with no declaration", () => {
    expect(run({ "apps/crm/SECURITY.md": addendum("None declared.") }, []).ok).toBe(true);
    expect(run({ "apps/crm/SECURITY.md": "# CRM security\n\n## Threat model\n\nText.\n" }, []).ok).toBe(true);
    expect(run({ "apps/crm/app.json": "{}" }, []).ok).toBe(true);
  });

  it("fails a declaration the addendum does not name, a missing section and a missing SECURITY.md included", () => {
    for (const files of [
      { "apps/crm/SECURITY.md": addendum("None declared.") },
      { "apps/crm/SECURITY.md": "# CRM security\n" },
      { "apps/crm/app.json": "{}" },
    ]) {
      const verdict = run(files, [GRANT]);
      expect(messages(verdict)).toEqual([expect.stringContaining("the kernel grants crm.user automatically and apps/crm/SECURITY.md")]);
      for (const message of messages(verdict)) expectCites(message, "checkAutomaticGrantAddenda", ["AUTHZ-14"]);
    }
  });

  it("fails a grant the addendum names that the kernel does not declare", () => {
    expect(messages(run({ "apps/crm/SECURITY.md": addendum(LINE) }, []))).toEqual([
      expect.stringContaining("names crm.user and the kernel declares no automatic grant of it"),
    ]);
  });

  it("fails a domain set or a decided in that differs", () => {
    expect(messages(run({ "apps/crm/SECURITY.md": addendum(LINE) }, [{ ...GRANT, email_domains: ["acme.com"] }]))).toEqual([
      expect.stringContaining("crm.user: the kernel's domains (acme.com) are not"),
    ]);
    expect(messages(run({ "apps/crm/SECURITY.md": addendum(LINE) }, [{ ...GRANT, decided_in: "docs/adr/0043-other.md" }]))).toEqual([
      expect.stringContaining("crm.user: the kernel's decided_in (docs/adr/0043-other.md) is not"),
    ]);
  });

  it("fails a kernel that hands in no list, a malformed declaration, one for no app, and an unreadable or contradictory section", () => {
    expect(messages(run({}, undefined))).toEqual([expect.stringContaining("no automaticGrants was handed in")]);
    expect(run({ "apps/crm/app.json": "{}" }, undefined).findings).toHaveLength(1);
    expect(messages(run({}, [{ ...GRANT, role: "crm.admin" }]))).toEqual([expect.stringContaining("never confers administration")]);
    expect(messages(run({}, [GRANT]))).toEqual([expect.stringContaining("for crm, which has no directory under apps/")]);
    expect(messages(run({ "apps/crm/SECURITY.md": addendum("- role: `crm.user`; decided in: `x.md`") }, []))).toEqual([
      expect.stringContaining("holds a line that names no role, domains and decided in"),
    ]);
    expect(messages(run({ "apps/crm/SECURITY.md": addendum(`None declared.\n\n${LINE}`) }, [GRANT]))).toEqual([
      expect.stringContaining('says "None declared." and names a grant'),
    ]);
  });

  it("fails a role named twice, and reads a grant under a repeated heading", () => {
    // A stale bullet left beside the current one would otherwise pass on the first match.
    const stale = "- role: `crm.user`; domains: `old.com`; decided in: `docs/adr/0042-acme-crm.md`";
    expect(messages(run({ "apps/crm/SECURITY.md": addendum(`${LINE}\n${stale}`) }, [GRANT]))).toEqual([
      expect.stringContaining("names crm.user more than once"),
    ]);
    // A grant under an earlier "Automatic grants" heading is not dropped by a later one.
    const twice = `${addendum(LINE)}\n## Automatic grants\n\nNone declared.\n`;
    expect(messages(run({ "apps/crm/SECURITY.md": twice }, []))).toEqual(
      expect.arrayContaining([expect.stringContaining("names crm.user and the kernel declares no automatic grant of it")]),
    );
  });

  it("needs no kernel's list where no app is the kernel", () => {
    expect(checkAutomaticGrantAddenda({ tree: repositoryTree({ "apps/crm/app.json": "{}" }), apps: ["crm"], automaticGrants: undefined }).ok).toBe(true);
  });

  it("reads the template's section as grant-only", () => {
    expect(addendumGrants(addendum("None declared."))).toEqual({ grants: [], unread: [], none: true });
  });
});
