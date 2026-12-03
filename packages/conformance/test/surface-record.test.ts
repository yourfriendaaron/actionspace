import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { expectCites } from "./corpus.js";
import { checkSurfaceRecord, SURFACE_RECORD_CLOSE, SURFACE_RECORD_OPEN, writeSurfaceRecord } from "../src/surface-record.js";

const snapshot = JSON.parse(readFileSync(new URL("./capability-snapshot.json", import.meta.url), "utf8"));
const matrix = JSON.parse(readFileSync(new URL("./surface-matrix.json", import.meta.url), "utf8"));

const cell = (fact: string, offered: boolean) => ({ fact, offered });
const omitted = [
  {
    capability: "erase_user_data",
    cli: cell("default", true),
    job: cell("declared", false),
    mcp: cell("declared", false),
    rest: cell("rest_binding", true),
    ui: cell("unnamed", false),
  },
];
const row = (over: Record<string, unknown>) => ({
  name: "close_round",
  title: "Close a round",
  side_effects: ["write"],
  surfaces: ["mcp", "rest"],
  rest: { method: "POST", path: "/v1/rounds/{round_id}/close", success: 200 },
  ...over,
});
const base = { snapshot: [row({})], matrix: [] as unknown[], readme: "" };

describe("the committed fixtures pass", () => {
  it("passes", () => {
    // The reference registry's omissions are recorded in its README (`CAP-15`(a)).
    const readme = readFileSync(new URL("../../capability/src/examples/invoice-approval/README.md", import.meta.url), "utf8");
    const v = checkSurfaceRecord({ snapshot, matrix, readme });
    expect(v.ok, v.report).toBe(true);
  });
});

describe("CAP-15 / MCP-15 omission record", () => {
  it("fails an unrecorded omission on each surface, citing both rules", () => {
    const v = checkSurfaceRecord({ ...base, matrix: omitted, readme: "erase_user_data_v2 CAP-15 (a)" });
    expect(v.findings.map((f) => f.surface)).toEqual(["job", "mcp"]);
    expectCites(v.report, "report");
    expect(v.report).toContain("MCP-15");
  });
  it("passes a README line with the name, CAP-15 and the letter", () => {
    const readme = "- `erase_user_data`: CAP-15 (a), credential material.";
    expect(checkSurfaceRecord({ ...base, matrix: omitted, readme }).ok).toBe(true);
  });
  it("a surfaces list citing CAP-15 (d) or (e) passes the surface check", () => {
    for (const letter of ["d", "e"]) {
      const readme = `- \`erase_user_data\`: CAP-15 (${letter}).`;
      expect(checkSurfaceRecord({ ...base, matrix: omitted, readme }).ok, letter).toBe(true);
    }
    // (c) is the matrix's own record; a README cannot claim it.
    expect(checkSurfaceRecord({ ...base, matrix: omitted, readme: "erase_user_data CAP-15 (c)" }).ok).toBe(false);
  });
  it("fails a README line without the letter or CAP-15", () => {
    for (const readme of ["erase_user_data CAP-15", "erase_user_data (a)", "erase_user_data is off mcp for a reason, CAP-15"]) {
      expect(checkSurfaceRecord({ ...base, matrix: omitted, readme }).ok).toBe(false);
    }
  });
  it("passes a departure citing CAP-15 and naming the capability", () => {
    const departures = "# Departures\n\nCAP-15: no MCP endpoint; erase_user_data is job-only.\n";
    expect(checkSurfaceRecord({ ...base, matrix: omitted, departures }).ok).toBe(true);
    const apart = "CAP-15: no endpoint.\n\nerase_user_data stays.";
    expect(checkSurfaceRecord({ ...base, matrix: omitted, departures: apart }).ok).toBe(false);
  });
  it("passes an omission a package ships for its own capability, surface by surface", () => {
    const shipped = [{ capability: "erase_user_data", off: ["job"], class: "b", why: "Hard-deletes; no reversal." }];
    // `mcp` stays unrecorded: the shipped record names `job` alone.
    expect(checkSurfaceRecord({ ...base, matrix: omitted, omissions: shipped }).findings.map((f) => f.surface)).toEqual(["mcp"]);
    const both = [{ ...shipped[0]!, off: ["job", "mcp"] }];
    expect(checkSurfaceRecord({ ...base, matrix: omitted, omissions: both }).ok).toBe(true);
  });
  it("fails a shipped record for another capability or without a recorded letter", () => {
    for (const record of [
      { capability: "erase_user_data_v2", off: ["job", "mcp"], class: "b" },
      { capability: "erase_user_data", off: ["job", "mcp"], class: "c" },
    ]) {
      expect(checkSurfaceRecord({ ...base, matrix: omitted, omissions: [record] }).ok, JSON.stringify(record)).toBe(false);
    }
  });
});

describe("CAP-15 generated surface record", () => {
  const two = [
    ...omitted,
    { capability: "issue_link", mcp: cell("declared", false), cli: cell("declared", false), rest: cell("rest_binding", true) },
    { capability: "list_notes", job: cell("declared", false), cli: cell("declared", false), mcp: cell("declared", false) },
  ];
  const rows = [
    row({ name: "erase_user_data", side_effects: ["destructive"] }),
    row({ name: "issue_link", presigned_link: { kind: "download" } }),
    row({ name: "list_notes", side_effects: ["read"] }),
  ];
  const input = { snapshot: rows, matrix: two, readme: "# desk\n\nThe desk app.\n" };

  it("records every unrecorded declared omission with the letter its facts give, and the check passes it", () => {
    const readme = writeSurfaceRecord(input);
    expect(readme).toBe(
      [
        "# desk",
        "",
        "The desk app.",
        "",
        SURFACE_RECORD_OPEN,
        "- `erase_user_data` is off mcp and job: CAP-15 (b), it is destructive or invokes a destructive capability.",
        "- `issue_link` is off mcp and cli: CAP-15 (a), it issues a presigned link, a bearer credential (SEC-29).",
        "- `list_notes` is off mcp, job and cli: CAP-15 (d), its declared surfaces give it no caller there.",
        SURFACE_RECORD_CLOSE,
        "",
      ].join("\n"),
    );
    expect(checkSurfaceRecord({ ...input, readme }).ok).toBe(true);
    expect(writeSurfaceRecord({ ...input, readme })).toBe(readme);
  });

  it("gives an upload ticket issuer, on mcp alone, omission (a) (SEC-29)", () => {
    const readme = writeSurfaceRecord({
      snapshot: [row({ name: "upload_file", surfaces: ["mcp"], file_intake: "upload_ticket" })],
      matrix: [{ capability: "upload_file", ui: cell("declared", false), cli: cell("declared", false) }],
      readme: "# desk\n",
    });
    expect(readme).toContain("- `upload_file` is off ui and cli: CAP-15 (a), it issues an upload ticket, a bearer credential for the AI app's sandbox alone (SEC-29).");
  });

  it("names both credentials a capability that issues a presigned link and an upload ticket holds", () => {
    const readme = writeSurfaceRecord({
      snapshot: [row({ name: "share_file", surfaces: ["mcp"], presigned_link: { kind: "download" }, file_intake: "upload_ticket" })],
      matrix: [{ capability: "share_file", ui: cell("declared", false), cli: cell("declared", false) }],
      readme: "# desk\n",
    });
    expect(readme).toContain(
      "- `share_file` is off ui and cli: CAP-15 (a), it issues a presigned link, a bearer credential (SEC-29) and it issues an upload ticket, a bearer credential for the AI app's sandbox alone (SEC-29).",
    );
    expect(checkSurfaceRecord({ snapshot: [row({ name: "share_file", surfaces: ["mcp"], presigned_link: { kind: "download" }, file_intake: "upload_ticket" })], matrix: [{ capability: "share_file", ui: cell("declared", false), cli: cell("declared", false) }], readme }).ok).toBe(true);
  });

  it("keeps a line's edited letter and reason, rewrites its surfaces, and skips what is recorded elsewhere", () => {
    const edited = writeSurfaceRecord(input).replace("CAP-15 (d), its declared surfaces give it no caller there.", "CAP-15 (e), the person's own list.");
    const fewer = [two[0], two[1], { capability: "list_notes", cli: cell("declared", false) }];
    const hand = edited.replace("The desk app.", "The desk app. `issue_link` stays off agents: CAP-15 (a), credential material.");
    const out = writeSurfaceRecord({ ...input, matrix: fewer, readme: hand });
    expect(out).toContain("- `list_notes` is off cli: CAP-15 (e), the person's own list.");
    expect(out).not.toContain("- `issue_link` is off");
    const departures = "CAP-15: erase_user_data is an operator's act.";
    expect(writeSurfaceRecord({ ...input, readme: out, matrix: fewer, departures })).not.toContain("- `erase_user_data` is off");
    const none = writeSurfaceRecord({ ...input, matrix: [], readme: out });
    expect(none).not.toContain(SURFACE_RECORD_OPEN);
    expect(writeSurfaceRecord({ ...input, matrix: [] })).toBe(input.readme);
    // Catches: removing a record appended at the README's end leaving a trailing blank line.
    expect(writeSurfaceRecord({ ...input, matrix: [], readme: writeSurfaceRecord(input) })).toBe("# desk\n\nThe desk app.\n");
  });

  it("writes a shipped record's letter and reason for an omission it covers on every surface, over an edited line, and the check passes it with or without the records", () => {
    const shipped = [{ capability: "list_notes", off: ["mcp", "job", "cli"], class: "e", why: "The person's own list, read on their page." }];
    const edited = writeSurfaceRecord(input).replace("CAP-15 (d), its declared surfaces give it no caller there.", "CAP-15 (b), edited.");
    const out = writeSurfaceRecord({ ...input, readme: edited, omissions: shipped });
    expect(out).toContain("- `list_notes` is off mcp, job and cli: CAP-15 (e), the person's own list, read on their page.\n");
    expect(out).toContain("- `issue_link` is off mcp and cli: CAP-15 (a)");
    expect(checkSurfaceRecord({ ...input, omissions: shipped, readme: out }).ok).toBe(true);
    expect(checkSurfaceRecord({ ...input, readme: out }).ok).toBe(true);
    expect(writeSurfaceRecord({ ...input, readme: out })).toBe(out);
    const acronym = [{ ...shipped[0]!, why: "MCP has no caller for it" }];
    expect(writeSurfaceRecord({ ...input, omissions: acronym })).toContain("CAP-15 (e), MCP has no caller for it.\n");
    const partial = [{ ...shipped[0]!, off: ["mcp"] }];
    expect(writeSurfaceRecord({ ...input, omissions: partial })).toContain(
      "- `list_notes` is off mcp, job and cli: CAP-15 (d), its declared surfaces give it no caller there.",
    );
  });

  it("refuses a record that disagrees with the matrix, naming writeSurfaceRecord, and passes it regenerated", () => {
    const readme = writeSurfaceRecord(input);
    const stale = readme.replace("is off mcp and job", "is off mcp");
    const v = checkSurfaceRecord({ ...input, readme: stale });
    expect(v.ok).toBe(false);
    expect(v.report).toContain("rewrite it with writeSurfaceRecord");
    expectCites(v.report, "report");
    const gone = checkSurfaceRecord({ ...input, matrix: two.slice(1), readme });
    expect(gone.ok).toBe(false);
    const claimed = readme.replace("CAP-15 (d)", "CAP-15 (c)");
    expect(checkSurfaceRecord({ ...input, readme: claimed }).ok).toBe(false);
    expect(checkSurfaceRecord({ ...input, readme: writeSurfaceRecord({ ...input, readme: stale }) }).ok).toBe(true);
  });

  it("names writeSurfaceRecord for an omission no record holds", () => {
    const v = checkSurfaceRecord(input);
    expect(v.ok).toBe(false);
    expect(v.findings[0]?.message).toContain("Rewrite the README's surface record with writeSurfaceRecord");
  });
});

describe("MCP-04 titles", () => {
  const fails = (title: unknown, app?: string) => {
    const v = checkSurfaceRecord({ ...base, snapshot: [row({ title })], matrix: [{ capability: "close_round", mcp: cell("default", true) }], ...(app ? { app } : {}) });
    expect(v.ok).toBe(false);
    expectCites(v.report, "report");
    expect(v.findings[0]?.rule).toBe("MCP-04");
  };
  it("fails empty, lowercase, prefixed and name-equal titles", () => {
    fails("");
    fails("close a round");
    fails("Desk - Close a round", "desk");
    fails("Desk: Close a round");
    fails("close_round");
  });
  it("ignores a title off mcp", () => {
    const v = checkSurfaceRecord({ ...base, snapshot: [row({ title: "" })], matrix: [{ capability: "close_round", mcp: cell("declared", false) }], readme: "close_round CAP-15 (b)" });
    expect(v.ok).toBe(true);
  });
});

describe("API-04 and API-06 routes", () => {
  const paths = (rest: unknown, side_effects = ["write"]) =>
    checkSurfaceRecord({ ...base, snapshot: [row({ rest, side_effects, surfaces: [] })] });
  it("fails a segment that restates the method, citing API-04", () => {
    for (const path of ["/v1/getFirm", "/v1/firms/create", "/v1/firms/{firm_id}/update", "/v1/firms/list", "/v1/firms/delete-all"]) {
      const v = paths({ method: "POST", path });
      expect(v.ok, path).toBe(false);
      expectCites(v.report, path);
    }
  });
  it("fails a GET that writes, citing API-06", () => {
    const v = paths({ method: "GET", path: "/v1/rounds/{round_id}/close" });
    expect(v.findings.map((f) => f.rule)).toEqual(["API-06"]);
    expect(v.report).toContain("API-06 (");
    expectCites(v.report, "report");
  });
  it("fails a GET on a read that declares invokes_destructive, citing API-06", () => {
    const get = { method: "GET", path: "/v1/rounds/{round_id}/turn" };
    const row_ = (invokes_destructive: true | null) =>
      checkSurfaceRecord({ ...base, snapshot: [row({ rest: get, side_effects: ["read"], surfaces: [], invokes_destructive })] });
    expect(row_(null).findings).toEqual([]);
    expect(row_(true).findings.map((f) => f.rule)).toEqual(["API-06"]);
  });
  it("passes the rule's own shapes", () => {
    for (const [method, path] of [["POST", "/v1/rounds/{round_id}/close"], ["GET", "/v1/firms"], ["POST", "/v1/contacts/lookup"], ["PATCH", "/v1/profile"], ["GET", "/v1/posts"]]) {
      expect(paths({ method, path }, method === "GET" ? ["read"] : ["write"]).ok, path).toBe(true);
    }
  });
});
