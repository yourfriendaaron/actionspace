/**
 * Each fixture tree under `fixtures/source-reach` breaks one rule and fails
 * naming it; `clean` declares everything it reaches and passes.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  LIST_BODY,
  checkContactDispatchPath,
  checkOneDispatchPath,
  checkSourceReach,
  moduleGraph,
  readPackageSource,
  readSourceTree,
  sourceReachCheck,
  sourceReachExportsCheck,
  type SourceReachFinding,
  type SourceReachRow,
} from "../src/source-reach.js";
import { expectCites } from "./corpus.js";

function fixture(name: string): { files: Map<string, string>; snapshot: SourceReachRow[] } {
  const root = fileURLToPath(new URL(`./fixtures/source-reach/${name}/`, import.meta.url));
  return {
    files: readSourceTree(`${root}src`),
    snapshot: JSON.parse(readFileSync(`${root}snapshot.json`, "utf8")) as SourceReachRow[],
  };
}

/** The one finding of a verdict, its message citing `rule`. */
function only(findings: readonly SourceReachFinding[], rule: string): SourceReachFinding {
  expect(findings.map((finding) => finding.message)).toHaveLength(1);
  const finding = findings[0] as SourceReachFinding;
  expect(finding.message).toContain(`${rule} (`);
  expectCites(finding.message, finding.kind);
  return finding;
}

const LIST = { properties: { items: { type: "array" }, page: {}, page_size: {}, total_items: {} } };

describe("checkSourceReachExportsAndBuilders holds what checkSourceReach does not follow (CAP-08)", () => {
  const remove = 'async function remove(tx, id) { await tx.query("DELETE FROM crm.firm WHERE id = $1", [id]); }';
  const block = (head: string, body: string): string =>
    `${head}\nexport const closeFirm = define({ name: "close_firm", handler: async (ctx, input) => { ${body} } });`;
  const WRITE = [{ name: "close_firm", side_effects: ["write"], surfaces: ["mcp"], output: {} }] as unknown as SourceReachRow[];
  const both = async (capability: string, rest: Record<string, string>, reach = {}): Promise<{ first: string[]; second: string[] }> => {
    const source = new Map(Object.entries({ "capabilities/firm/close.ts": capability, ...rest }));
    const app = { rows: WRITE, hasSource: true, own: { reach }, source, moduleGraph: async () => moduleGraph(source) };
    const facts = async (check: typeof sourceReachCheck): Promise<string[]> =>
      ((await check.run?.(app as unknown as Parameters<NonNullable<typeof check.run>>[0])) as SourceReachFinding[]).map((finding) => `${finding.kind} ${finding.fact}`);
    return { first: await facts(sourceReachCheck), second: await facts(sourceReachExportsCheck) };
  };
  const RENAMED = [
    block('import { removeFirm } from "../../domain/firm.js";', "await removeFirm(ctx.tx, input.id);"),
    { "domain/firm.ts": `${remove}\nexport { remove as removeFirm };` },
  ] as const;
  const SCHEMA = { "db/schema.ts": 'export const firm = pgTable("firm", {});\nexport const note = crm.table("note", {}).enableRLS();' };

  it.each<[string, string, Record<string, string>]>([
    ["an export list that renames", ...RENAMED],
    [
      "a barrel that imports and then exports",
      block('import { remove } from "../../domain/index.js";', "await remove(ctx.tx, input.id);"),
      { "domain/index.ts": 'import { remove } from "./firm.js";\nexport { remove };', "domain/firm.ts": `export ${remove}` },
    ],
    ["a query builder's delete", block('import { firm } from "../../db/schema.js";', "await ctx.tx.delete(firm).where(eq(firm.id, input.id));"), SCHEMA],
    ["a builder's delete of a schema's table through a namespace", block('import * as schema from "../../db/schema.js";', "await ctx.tx.delete(schema.note);"), SCHEMA],
  ])("owes destructive for %s", async (_name, capability, rest) => {
    expect(await both(capability, rest)).toEqual({ first: [], second: ["undeclared destructive"] });
  });

  it("reads no delete of a Map, a Set, parameters, headers, storage or an HTTP client", async () => {
    const body = "seen.delete(input.id); params.delete(key); headers.delete(name); await storage.delete(path); await http.delete(url); cache.delete(firm.id);";
    const head = 'import { firm } from "../../db/schema.js";\nimport { url, path } from "../../paths.js";\nconst seen = new Map();';
    expect(await both(block(head, body), { ...SCHEMA, "paths.ts": 'export const url = "https://api.acme.test/firm";\nexport const path = "firm/logo";' })).toEqual({ first: [], second: [] });
  });

  it("leaves to checkSourceReach what checkSourceReach reports", async () => {
    const capability = block(`import { firm } from "../../db/schema.js";\n${remove}`, "await remove(ctx.tx, input.id); await ctx.tx.delete(firm);");
    expect(await both(capability, SCHEMA)).toEqual({ first: ["undeclared destructive"], second: [] });
  });

  it("takes one notOwed entry for either walk, and still calls one neither matches stale", async () => {
    const owed = { capability: "close_firm", fact: "destructive", reason: "the row is a draft" };
    expect(await both(...RENAMED, { notOwed: [owed] })).toEqual({ first: [], second: [] });
    expect(await both(...RENAMED, { notOwed: [{ ...owed, fact: "external" }] })).toEqual({ first: ["stale_exemption external"], second: ["undeclared destructive"] });
  });
});

describe("external is owed for what a capability reaches (CAP-08)", () => {
  it("fails a capability declaring read that composes one declaring external", () => {
    const verdict = checkSourceReach(fixture("composed"));
    expect(verdict.ok).toBe(false);
    const finding = only(verdict.findings, "CAP-08");
    expect(finding).toMatchObject({ kind: "undeclared", capability: "propose_meeting_times", fact: "external" });
    expect(finding.path).toEqual(["propose_meeting_times", "check_availability"]);
    expect(verdict.report).toContain("composes check_availability, which declares external");
  });

  it("fails both when neither declares it: the walk goes through the composed block to the connector", () => {
    const { files, snapshot } = fixture("composed");
    const verdict = checkSourceReach({ files, snapshot: snapshot.map((row) => ({ ...row, side_effects: ["read"] })) });
    expect(verdict.findings.map((finding) => [finding.capability, finding.path.at(-1)])).toEqual([
      ["check_availability", "connectors/calendar.ts:fetchBusy"],
      ["propose_meeting_times", "connectors/calendar.ts:fetchBusy"],
    ]);
    for (const finding of verdict.findings) expectCites(finding.message, finding.capability);
  });

  it("carries inference and learning across a composition edge from the snapshot row", () => {
    const { files, snapshot } = fixture("composed");
    const verdict = checkSourceReach({
      files,
      snapshot: snapshot.map((row) => ({ ...row, side_effects: ["read", "external", "inference", "learning"] })),
      notOwed: [],
    });
    expect(verdict.ok).toBe(true);
    const short = checkSourceReach({
      files,
      snapshot: snapshot.map((row) =>
        row.name === "check_availability" ? { ...row, side_effects: [...row.side_effects, "inference"] } : row,
      ),
    });
    expect(short.findings.map((finding) => finding.fact)).toEqual(["external", "inference"]);
  });

  it("reads the connectors pattern as an option", () => {
    const { files, snapshot } = fixture("composed");
    const verdict = checkSourceReach({
      files,
      snapshot: snapshot.map((row) => ({ ...row, side_effects: ["read"] })),
      connectors: /\/vendors\//,
    });
    expect(verdict.ok).toBe(true);
  });

  it("reads a caller's global pattern statelessly, over every declaration", () => {
    const { files, snapshot } = fixture("composed");
    const verdict = checkSourceReach({
      files,
      snapshot: snapshot.map((row) => ({ ...row, side_effects: ["read"] })),
      // `test` under `g` would leave `lastIndex` past the match for the second declaration.
      connectors: /\/connectors\//g,
    });
    expect(verdict.findings.map((finding) => finding.capability)).toEqual([
      "check_availability",
      "propose_meeting_times",
    ]);
  });

  it("runs an adopter's detector beside its own", () => {
    const { files, snapshot } = fixture("clean");
    const verdict = checkSourceReach({
      files,
      snapshot,
      detectors: [{ fact: "inference", reaches: (d) => (d.refs.has("freeHours") ? "freeHours" : undefined) }],
    });
    expect(verdict.findings.map((finding) => `${finding.capability} ${finding.fact}`)).toEqual([
      "propose_meeting_times inference",
      "suggest_hours inference",
    ]);
  });
});

describe("write is owed for what a capability composes (CAP-08, MCP-03)", () => {
  const files = new Map([
    [
      "capabilities/note.ts",
      [
        'export const createNote = define({ name: "create_note", handler: () => ({}) });',
        'export const readNote = define({ name: "read_note", handler: (i, ctx) => ctx.invoke(createNote, i) });',
      ].join("\n"),
    ],
  ]);
  const snapshot = [
    { name: "create_note", surfaces: ["rest", "mcp"], side_effects: ["write"] },
    { name: "read_note", surfaces: ["rest", "mcp"], side_effects: ["read"] },
  ];

  it("fails a read-only capability that composes one declaring write", () => {
    const verdict = checkSourceReach({ files, snapshot });
    expect(verdict.ok).toBe(false);
    const finding = only(verdict.findings, "CAP-08");
    expect(finding).toMatchObject({ kind: "undeclared", capability: "read_note", fact: "write" });
    expect(finding.path).toEqual(["read_note", "create_note"]);
    expect(finding.message).toContain("read-only");
  });

  it("passes it when the composing row declares destructive, which is a write", () => {
    const declared = snapshot.map((row) =>
      row.name === "read_note" ? { ...row, side_effects: ["destructive"] } : row,
    );
    expect(checkSourceReach({ files, snapshot: declared }).findings).toEqual([]);
  });
});

describe("destructive is owed for a reached delete (CAP-08)", () => {
  it("fails a capability declaring write that reaches DELETE FROM through a repository", () => {
    const verdict = checkSourceReach(fixture("deletes"));
    expect(verdict.ok).toBe(false);
    const finding = only(verdict.findings, "CAP-08");
    expect(finding).toMatchObject({ kind: "undeclared", capability: "erase_spend_policy", fact: "destructive" });
    expect(finding.path).toEqual(["erase_spend_policy", "repositories/spend-policy.ts:removePolicy"]);
    expect(finding.message).toContain("reaches DELETE FROM");
  });

  it("matches TRUNCATE and lower case, and reads the pattern as an option", () => {
    const files = new Map([
      [
        "capabilities/log.ts",
        'export const clearLog = define({ name: "clear_log", handler: (_i, ctx) => ctx.query(`truncate audit.log`) });',
      ],
    ]);
    const snapshot = [{ name: "clear_log", surfaces: ["cli"], side_effects: ["write"] }];
    only(checkSourceReach({ files, snapshot }).findings, "CAP-08");
    expect(checkSourceReach({ files, snapshot, destructiveSql: /\bDROP\s+TABLE\b/i }).ok).toBe(true);
  });

  it("passes a reasoned exemption, and fails it once nothing matches it or its reason is empty", () => {
    const { files, snapshot } = fixture("deletes");
    const reason = "removePolicy runs only for a draft, which no one has seen";
    const entry = { capability: "erase_spend_policy", fact: "destructive", reason };
    expect(checkSourceReach({ files, snapshot, notOwed: [entry] }).ok).toBe(true);

    const unreasoned = checkSourceReach({ files, snapshot, notOwed: [{ ...entry, reason: " " }] });
    expect(only(unreasoned.findings, "CAP-08").kind).toBe("unreasoned_exemption");

    const declared = snapshot.map((row) => ({ ...row, side_effects: ["write", "destructive"] }));
    expect(checkSourceReach({ files, snapshot: declared, notOwed: [entry] }).ok).toBe(true);

    const stale = checkSourceReach({ files, snapshot, notOwed: [{ ...entry, capability: "rename_spend_policy" }] });
    expect(stale.findings.map((finding) => finding.kind).sort()).toEqual(["stale_exemption", "undeclared"]);
    for (const finding of stale.findings) expectCites(finding.message, finding.kind);
  });
});

describe("destructive is not owed for what a composed capability does under its own gate (CAP-08)", () => {
  const erase = [
    'import { removePolicy } from "../repositories/policy.js";',
    'export const erasePolicy = define({ name: "erase_policy", handler: (_i, ctx) => removePolicy(ctx) });',
  ].join("\n");
  const repository = "export const removePolicy = (ctx) => ctx.query(`DELETE FROM policy`);";
  const rows = (root: string[], composed: string[], invokes_destructive = true) => [
    { name: "run_turn", surfaces: ["rest"], side_effects: root, invokes_destructive },
    { name: "erase_policy", surfaces: ["rest"], side_effects: composed },
  ];
  const dispatching = new Map([
    [
      "capabilities/turn.ts",
      [
        'import { erasePolicy } from "./policy.js";',
        'export const runTurn = define({ name: "run_turn", handler: (i, ctx) => ctx.invoke(erasePolicy, i) });',
      ].join("\n"),
    ],
    ["capabilities/policy.ts", erase],
    ["repositories/policy.ts", repository],
  ]);

  it("passes a capability that only dispatches to one declaring destructive", () => {
    const verdict = checkSourceReach({ files: dispatching, snapshot: rows(["write"], ["write", "destructive"]) });
    expect(verdict.findings).toEqual([]);
  });

  it("still holds the composed capability to its own delete", () => {
    const verdict = checkSourceReach({ files: dispatching, snapshot: rows(["write"], ["write"]) });
    const finding = only(verdict.findings, "CAP-08");
    expect(finding).toMatchObject({ kind: "undeclared", capability: "erase_policy", fact: "destructive" });
  });

  it("fails a capability that also reaches the delete outside the composed one, by the longer path", () => {
    const files = new Map(dispatching);
    files.set(
      "capabilities/turn.ts",
      [
        'import { erasePolicy } from "./policy.js";',
        'import { tidy } from "../domain/tidy.js";',
        'export const runTurn = define({ name: "run_turn", handler: (i, ctx) => { tidy(ctx); return ctx.invoke(erasePolicy, i); } });',
      ].join("\n"),
    );
    files.set(
      "domain/tidy.ts",
      [
        'import { removePolicy } from "../repositories/policy.js";',
        "const sweep = (ctx) => removePolicy(ctx);",
        "export const tidy = (ctx) => sweep(ctx);",
      ].join("\n"),
    );
    const verdict = checkSourceReach({ files, snapshot: rows(["write"], ["write", "destructive"]) });
    const finding = only(verdict.findings, "CAP-08");
    expect(finding).toMatchObject({ kind: "undeclared", capability: "run_turn", fact: "destructive" });
    expect(finding.path).toEqual(["run_turn", "domain/tidy.ts:tidy", "domain/tidy.ts:sweep", "repositories/policy.ts:removePolicy"]);
  });

  it("fails a capability composing a destructive one without invokes_destructive, which its own destructive flag also answers", () => {
    const verdict = checkSourceReach({ files: dispatching, snapshot: rows(["write"], ["write", "destructive"], false) });
    const finding = only(verdict.findings, "CAP-08");
    expect(finding).toMatchObject({ kind: "undeclared", capability: "run_turn", fact: "invokes_destructive" });
    expect(finding.path).toEqual(["run_turn", "erase_policy"]);
    expect(finding.message).toContain("MCP-03 (");
    const flagged = rows(["write", "destructive"], ["write", "destructive"], false);
    expect(checkSourceReach({ files: dispatching, snapshot: flagged }).findings).toEqual([]);
  });

  it("fails a root two compositions from the destructive one, and the one between", () => {
    const files = new Map(dispatching);
    files.set(
      "capabilities/session.ts",
      [
        'import { runTurn } from "./turn.js";',
        'export const openSession = define({ name: "open_session", handler: (i, ctx) => ctx.invoke(runTurn, i) });',
      ].join("\n"),
    );
    const snapshot = (declared: boolean) => [
      ...rows(["write"], ["write", "destructive"], declared),
      { name: "open_session", surfaces: ["rest", "mcp"], side_effects: ["read", "write"], invokes_destructive: declared },
    ];
    expect(checkSourceReach({ files, snapshot: snapshot(true) }).findings).toEqual([]);
    const verdict = checkSourceReach({ files, snapshot: snapshot(false) });
    expect(verdict.findings.map((finding) => [finding.capability, finding.fact, finding.path])).toEqual([
      ["open_session", "invokes_destructive", ["open_session", "run_turn", "erase_policy"]],
      ["run_turn", "invokes_destructive", ["run_turn", "erase_policy"]],
    ]);
    for (const finding of verdict.findings) expectCites(finding.message, finding.capability);

    const middleOnly = snapshot(false).map((row) => (row.name === "run_turn" ? { ...row, invokes_destructive: true } : row));
    expect(checkSourceReach({ files, snapshot: middleOnly }).findings.map((finding) => finding.path)).toEqual([
      ["open_session", "run_turn"],
    ]);
  });

  it("carries external across the same edge", () => {
    const verdict = checkSourceReach({ files: dispatching, snapshot: rows(["write"], ["write", "destructive", "external"]) });
    expect(only(verdict.findings, "CAP-08")).toMatchObject({ capability: "run_turn", fact: "external" });
  });
});

describe("one notOwed entry covers every capability reaching through one helper (CAP-08)", () => {
  const files = new Map([
    [
      "capabilities/context.ts",
      [
        'import { releaseUnreferenced, purge } from "../repositories/context.js";',
        'export const closeThread = define({ name: "close_thread", handler: (_i, ctx) => releaseUnreferenced(ctx) });',
        'export const archiveThread = define({ name: "archive_thread", handler: (_i, ctx) => releaseUnreferenced(ctx) });',
        'export const eraseThread = define({ name: "erase_thread", handler: (_i, ctx) => { releaseUnreferenced(ctx); return purge(ctx); } });',
      ].join("\n"),
    ],
    [
      "repositories/context.ts",
      [
        "export function releaseUnreferenced(ctx) { return ctx.query(`DELETE FROM crm.context WHERE refs = 0`); }",
        "export function purge(ctx) { return ctx.query(`DELETE FROM crm.threads`); }",
      ].join("\n"),
    ],
  ]);
  const snapshot = ["close_thread", "archive_thread", "erase_thread"].map((name) => ({
    name,
    surfaces: ["rest"],
    side_effects: ["write"],
  }));
  const entry = {
    through: "repositories/context.ts:releaseUnreferenced",
    fact: "destructive",
    reason: "it deletes rows nothing references, which no user can see",
  };

  it("exempts the helper and still reports another delete the same capability reaches", () => {
    expect(checkSourceReach({ files, snapshot }).findings.map((finding) => finding.capability)).toEqual([
      "archive_thread",
      "close_thread",
      "erase_thread",
    ]);
    const finding = only(checkSourceReach({ files, snapshot, notOwed: [entry] }).findings, "CAP-08");
    expect(finding).toMatchObject({ kind: "undeclared", capability: "erase_thread", fact: "destructive" });
    expect(finding.path).toEqual(["erase_thread", "repositories/context.ts:purge"]);
  });

  it("narrows to one capability when the entry names both", () => {
    const verdict = checkSourceReach({ files, snapshot, notOwed: [{ ...entry, capability: "close_thread" }] });
    expect(verdict.findings.map((finding) => finding.capability)).toEqual(["archive_thread", "erase_thread"]);
  });

  it("fails an entry whose helper nothing reaches, and one naming neither", () => {
    for (const stale of [{ ...entry, through: "repositories/context.ts:gone" }, { fact: "destructive", reason: "x" }]) {
      const verdict = checkSourceReach({ files, snapshot, notOwed: [entry, stale] });
      expect(verdict.findings.map((finding) => finding.kind).sort()).toEqual(["stale_exemption", "undeclared"]);
      for (const finding of verdict.findings) expectCites(finding.message, finding.kind);
    }
  });
});

describe("a list on mcp returns no body of ingested text (MCP-10)", () => {
  it("fails a list capability on mcp that reaches wrapExternal with a body tag", () => {
    const verdict = checkSourceReach(fixture("list-bodies"));
    expect(verdict.ok).toBe(false);
    const finding = only(verdict.findings, "MCP-10");
    expect(finding).toMatchObject({ kind: "list_body", capability: "list_events", fact: LIST_BODY });
    expect(finding.path).toEqual(["list_events", "domain/event.ts:presentEvent"]);
    expect(finding.message).toContain('calls wrapExternal("event_body"');
  });

  it("passes the same list off mcp, and under a body pattern the tag does not match", () => {
    const { files, snapshot } = fixture("list-bodies");
    const offMcp = snapshot.map((row) => ({ ...row, surfaces: ["rest"] }));
    expect(checkSourceReach({ files, snapshot: offMcp }).ok).toBe(true);
    expect(checkSourceReach({ files, snapshot, bodyTag: /transcript/ }).ok).toBe(true);
  });

  it("fails a cursor-paged list that wraps through the app's own wrapper, once wrappers names it", () => {
    const { files, snapshot } = fixture("list-cursor");
    expect(checkSourceReach({ files, snapshot }).ok).toBe(true);
    const verdict = checkSourceReach({ files, snapshot, wrappers: ["wrapExternal", "wrapEventBody"] });
    const finding = only(verdict.findings, "MCP-10");
    expect(finding).toMatchObject({ kind: "list_body", capability: "list_events", fact: LIST_BODY });
    expect(finding.path).toEqual(["list_events", "domain/event.ts:summarize"]);
    expect(finding.message).toContain("calls wrapEventBody(…)");
    expect(checkSourceReach({ files, snapshot, wrappers: ["wrapEventSubject"] }).ok).toBe(true);
  });

  it("fails a wrapper call whose tag is computed, reading the identifier of the value it is given", () => {
    const handler = (value: string): Map<string, string> =>
      new Map([
        [
          "capabilities/events.ts",
          [
            'const TAG = process.env.WRAPPER_TAG ?? "event";',
            "export const listEvents = registry.define({",
            '  name: "list_events",',
            '  side_effects: ["read"],',
            `  handler: (row: { body: string }) => ${value},`,
            "});",
          ].join("\n"),
        ],
      ]);
    const snapshot = [{ name: "list_events", surfaces: ["mcp"], side_effects: ["read"], output: LIST }];
    // A computed tag is read by the value it is given, as the body's identifier.
    const flagged = handler("{ const body = row.body; return { items: [{ text: wrapExternal(TAG, body) }] }; }");
    expect(only(checkSourceReach({ files: flagged, snapshot }).findings, "MCP-10").message).toContain("calls wrapExternal(…)");
    // The named miss: a computed tag given a value that is not an identifier naming the body.
    const missed = handler("{ return { items: [{ text: wrapExternal(TAG, row.body) }] }; }");
    expect(checkSourceReach({ files: missed, snapshot }).ok).toBe(true);
  });

  it("runs an adopter's list_body detector only over a list on mcp", () => {
    const { files, snapshot } = fixture("list-cursor");
    const detectors = [{ fact: LIST_BODY, reaches: (d: { refs: ReadonlySet<string> }) => (d.refs.has("wrapEventBody") ? "wrapEventBody" : undefined) }];
    const verdict = checkSourceReach({ files, snapshot, detectors });
    expect(verdict.findings.map((finding) => finding.capability)).toEqual(["list_events"]);
  });

  it("passes a reasoned exemption and fails a stale one citing MCP-10", () => {
    const { files, snapshot } = fixture("list-bodies");
    const entry = { capability: "list_events", fact: LIST_BODY, reason: "the body is a 200-character preview" };
    expect(checkSourceReach({ files, snapshot, notOwed: [entry] }).ok).toBe(true);
    const stale = checkSourceReach({ files, snapshot, notOwed: [entry, { ...entry, capability: "read_event" }] });
    expect(only(stale.findings, "MCP-10").kind).toBe("stale_exemption");
  });
});

describe("a clean tree passes", () => {
  it("passes when every reach is declared, a connector type and SQL-looking prose aside", () => {
    const verdict = checkSourceReach(fixture("clean"));
    expect(verdict.findings).toEqual([]);
    expect(verdict.ok).toBe(true);
    expect(verdict.blocks).toBe(7);
    expect(verdict.report).toContain("7 capabilities");
  });
});

describe("a walk that reads nothing is not a pass", () => {
  it("fails a snapshot row with no define block", () => {
    const { snapshot } = fixture("clean");
    const verdict = checkSourceReach({ files: new Map(), snapshot });
    expect(verdict.findings.map((finding) => finding.kind)).toEqual(Array(7).fill("no_define_block"));
    for (const finding of verdict.findings) expectCites(finding.message, finding.capability);
  });

  it("reads the change read's row as the package's own declaration, and no other row (CAP-29)", () => {
    const watch = { types: [{ resource_type: "desk.ticket", read_scope: "desk:ticket.read" }] };
    const changeRead: SourceReachRow = { name: "list_changes", surfaces: ["rest"], side_effects: ["read"], watch };
    expect(checkSourceReach({ files: new Map(), snapshot: [changeRead] }).findings).toEqual([]);
    // A row without watch, or one claiming watch that declares more than a read, still owes its block.
    for (const row of [
      { ...changeRead, watch: null },
      { name: "close_ticket", surfaces: ["rest"], side_effects: ["write"] },
      { ...changeRead, side_effects: ["read", "destructive"] },
    ]) {
      const verdict = checkSourceReach({ files: new Map(), snapshot: [row] });
      expect(only(verdict.findings, "CAP-08")).toMatchObject({ kind: "no_define_block", capability: row.name });
    }
  });

  it("reads the search's row as the package's own declaration, and no other row (CAP-20)", () => {
    const search = { resource_types: [{ resource_type: "desk.ticket", read_scope: "desk:ticket.read" }], ranking_legs: [] };
    const searchRow: SourceReachRow = { name: "search_records", surfaces: ["rest", "mcp"], side_effects: ["read"], search };
    const embedded: SourceReachRow = { ...searchRow, side_effects: ["external", "read"] };
    expect(checkSourceReach({ files: new Map(), snapshot: [searchRow] }).findings).toEqual([]);
    expect(checkSourceReach({ files: new Map(), snapshot: [embedded] }).findings).toEqual([]);
    // A row without search, or one claiming search that declares a write or no read, still owes its block.
    for (const row of [
      { ...searchRow, search: null },
      { name: "close_ticket", surfaces: ["rest"], side_effects: ["write"] },
      { ...searchRow, side_effects: ["read", "write"] },
      { ...searchRow, side_effects: ["external"] },
    ]) {
      const verdict = checkSourceReach({ files: new Map(), snapshot: [row] });
      expect(only(verdict.findings, "CAP-08")).toMatchObject({ kind: "no_define_block", capability: row.name });
    }
  });

  it("reads the upload tool's row as the package's own declaration, and no other row (SEC-29a)", () => {
    const upload: SourceReachRow = { name: "upload_attachment", surfaces: ["mcp"], side_effects: ["write"], file_intake: "upload_ticket" };
    expect(checkSourceReach({ files: new Map(), snapshot: [upload] }).findings).toEqual([]);
    // A row without file_intake, or one claiming it that declares more than a write, still owes its block.
    for (const row of [
      { ...upload, file_intake: null },
      { ...upload, side_effects: ["write", "destructive"] },
      { ...upload, file_intake: "presigned" },
    ]) {
      const verdict = checkSourceReach({ files: new Map(), snapshot: [row] });
      expect(only(verdict.findings, "CAP-08")).toMatchObject({ kind: "no_define_block", capability: row.name });
    }
  });

  it("reads the derived erasure's row as the package's own declaration, and no other row (DATA-20a)", () => {
    const derived_erasure = { source_types: ["learn.firm"], derived_types: ["learn.note"], transcripts: true };
    const erasure: SourceReachRow = { name: "erase_derived", surfaces: ["cli", "job"], side_effects: ["destructive"], derived_erasure };
    expect(checkSourceReach({ files: new Map(), snapshot: [erasure] }).findings).toEqual([]);
    // A row without derived_erasure, or one claiming it that declares more than destructive, still owes its block.
    for (const row of [
      { ...erasure, derived_erasure: null },
      { name: "erase_firm", surfaces: ["cli"], side_effects: ["destructive"] },
      { ...erasure, side_effects: ["destructive", "external"] },
      { ...erasure, side_effects: [] },
    ]) {
      const verdict = checkSourceReach({ files: new Map(), snapshot: [row] });
      expect(only(verdict.findings, "CAP-08")).toMatchObject({ kind: "no_define_block", capability: row.name });
    }
  });

  it("fails a define block with no snapshot row", () => {
    const { files, snapshot } = fixture("clean");
    const verdict = checkSourceReach({ files, snapshot: snapshot.filter((row) => row.name !== "read_event") });
    const finding = only(verdict.findings, "CAP-08");
    expect(finding).toMatchObject({ kind: "no_snapshot_row", capability: "read_event" });
  });

  it("fails a define whose name does not resolve, until factories lists what it declares", () => {
    const files = new Map([
      [
        "capabilities/attachment.ts",
        [
          "export function attachmentRead(parent: { name: string }) {",
          "  return registry.define({ name: parent.name, handler: () => wrapExternal('attachment_body', '') });",
          "}",
        ].join("\n"),
      ],
    ]);
    const snapshot = [
      { name: "read_event_attachment", surfaces: ["mcp"], side_effects: ["read"], output: LIST },
      { name: "read_message_attachment", surfaces: ["rest"], side_effects: ["read"], output: LIST },
    ];
    const verdict = checkSourceReach({ files, snapshot });
    expect(verdict.findings.map((finding) => finding.kind)).toEqual([
      "unresolved_name",
      "no_define_block",
      "no_define_block",
    ]);
    expect(verdict.findings[0]?.capability).toBe("capabilities/attachment.ts parent.name");

    const listed = checkSourceReach({
      files,
      snapshot,
      factories: { "capabilities/attachment.ts parent.name": snapshot.map((row) => row.name) },
    });
    expect(only(listed.findings, "MCP-10").capability).toBe("read_event_attachment");
  });

  it("resolves a name held in a string constant, imported or local", () => {
    const files = new Map([
      ["names.ts", 'export const SEND = "send_note";'],
      [
        "capabilities/note.ts",
        'import { SEND } from "../names.js";\nexport const sendNote = define({ name: SEND, handler: noop });',
      ],
    ]);
    const snapshot = [{ name: "send_note", surfaces: ["rest"], side_effects: ["write"] }];
    expect(checkSourceReach({ files, snapshot }).ok).toBe(true);
  });
});

describe("an installed package's capabilities are walked in its shipped source (CAP-08)", () => {
  /** A kernel package as it ships: compiled JavaScript importing by `.js`. */
  const shipped = new Map([
    [
      "capabilities/grants.js",
      `import { insertGrant, purgeGrants } from "../db/grants.js";
export function declareGrants(registry) {
  registry.define({ name: "grant_role", handler: async (ctx, input) => insertGrant(ctx.unit, input) });
  registry.define({ name: "purge_roles", handler: async (ctx) => purgeGrants(ctx.unit) });
}`,
    ],
    [
      "db/grants.js",
      `export const insertGrant = (unit, row) => unit.query("INSERT INTO grants VALUES ($1)", [row]);
export const purgeGrants = (unit) => unit.query("DELETE FROM grants WHERE expired");`,
    ],
  ]);
  const own = new Map([["capabilities/invite.ts", `export const inviteUser = define({ name: "invite_user", handler: async () => ({}) });`]]);
  const snapshot: SourceReachRow[] = [
    { name: "invite_user", surfaces: ["rest"], side_effects: ["write"] },
    { name: "grant_role", surfaces: ["rest"], side_effects: ["write"] },
  ];
  const kernel = { name: "@acme/kernel", files: shipped };

  it("judges a package's computed name only where the app serves it, through factories", () => {
    const listing = new Map([
      ...shipped,
      [
        "capabilities/access.js",
        `export function declareAccess(registry, app) {
  const listName = app.listCapability;
  registry.define({ name: listName, handler: async (ctx) => ctx.unit.query("SELECT 1") });
}`,
      ],
    ]);
    const withListing = { name: "@acme/kernel", files: listing };
    // Not served: the block is the package's and nothing is owed.
    expect(checkSourceReach({ files: own, snapshot, packages: [withListing] }).findings).toEqual([]);
    // Served: the row has no define block until factories names it.
    const served = [...snapshot, { name: "list_notes_access", surfaces: ["rest"], side_effects: ["read"] } as SourceReachRow];
    expect(
      checkSourceReach({ files: own, snapshot: served, packages: [withListing] }).findings.map((finding) => [finding.kind, finding.capability]),
    ).toEqual([["no_define_block", "list_notes_access"]]);
    const factories = { "node_modules/@acme/kernel/capabilities/access.js listName": ["list_notes_access"] };
    expect(checkSourceReach({ files: own, snapshot: served, packages: [withListing], factories }).findings).toEqual([]);
  });

  it("finds no define block for a package's capability until packages hands in its source", () => {
    const without = checkSourceReach({ files: own, snapshot });
    expect(without.findings.map((finding) => [finding.kind, finding.capability])).toEqual([["no_define_block", "grant_role"]]);
    // purge_roles is the package's and has no snapshot row: the app does not declare it, so it is not judged.
    const verdict = checkSourceReach({ files: own, snapshot, packages: [kernel] });
    expect(verdict.findings).toEqual([]);
  });

  it("holds a package's capability to what its source reaches, under the package's path", () => {
    const declared = [...snapshot, { name: "purge_roles", surfaces: ["rest"], side_effects: ["write"] }];
    const verdict = checkSourceReach({ files: own, snapshot: declared, packages: [kernel] });
    const finding = only(verdict.findings, "CAP-08");
    expect(finding).toMatchObject({ kind: "undeclared", capability: "purge_roles", fact: "destructive" });
    expect(finding.path).toEqual(["purge_roles", "node_modules/@acme/kernel/db/grants.js:purgeGrants"]);
    const through = { through: "node_modules/@acme/kernel/db/grants.js:purgeGrants", fact: "destructive", reason: "fixture: the rows it deletes are expired grants" };
    expect(checkSourceReach({ files: own, snapshot: declared, packages: [kernel], notOwed: [through] }).findings).toEqual([]);
  });

  it("walks a package's source as it stands at each call, though the same files changed in place", () => {
    const declared = [...snapshot, { name: "purge_roles", surfaces: ["rest"], side_effects: ["write"] }];
    const files = new Map(shipped);
    const changing = { name: "@acme/kernel", files };
    expect(checkSourceReach({ files: own, snapshot: declared, packages: [changing] }).findings.map((finding) => finding.capability)).toEqual(["purge_roles"]);
    files.set("db/grants.js", `export const insertGrant = (unit, row) => unit.query("INSERT INTO grants VALUES ($1)", [row]);
export const purgeGrants = (unit) => unit.query("UPDATE grants SET expired = true");`);
    expect(checkSourceReach({ files: own, snapshot: declared, packages: [changing] }).findings).toEqual([]);
  });

  it("reports a package file that uses CommonJS, rather than walking it as an empty graph", () => {
    const commonjs = {
      name: "@acme/kernel",
      files: new Map([["capabilities/grants.js", 'const grants = require("../db/grants.js");\nmodule.exports = { grants };']]),
    };
    const verdict = checkSourceReach({ files: own, snapshot: [snapshot[0] as SourceReachRow], packages: [commonjs] });
    expect(verdict.findings.map((finding) => [finding.kind, finding.path])).toEqual([
      ["unreadable_source", ["node_modules/@acme/kernel/capabilities/grants.js"]],
    ]);
  });

  it("reports the exports.<name> and module.exports.<name> spellings too", () => {
    for (const text of ['exports.purge = () => 1;', 'module.exports.purge = () => 1;']) {
      const pkg = { name: "@acme/kernel", files: new Map([["capabilities/purge.js", text]]) };
      const verdict = checkSourceReach({ files: own, snapshot: [snapshot[0] as SourceReachRow], packages: [pkg] });
      expect(verdict.findings.map((finding) => finding.kind)).toContain("unreadable_source");
    }
  });

  it("does not take an ES module's createRequire for CommonJS", () => {
    const esm = {
      name: "@acme/kernel",
      files: new Map([["util/load.js", 'import { createRequire } from "node:module";\nconst require = createRequire(import.meta.url);\nexport const pkg = require("../package.json");']]),
    };
    const verdict = checkSourceReach({ files: own, snapshot: [snapshot[0] as SourceReachRow], packages: [esm] });
    expect(verdict.findings.filter((finding) => finding.kind === "unreadable_source")).toEqual([]);
  });

  it("reads a package's dist where it ships one, else its src, leaving out declarations, maps and tests", () => {
    const root = mkdtempSync(join(tmpdir(), "reach-package-"));
    try {
      const dist = join(root, "node_modules", "@acme", "kernel", "dist", "db");
      mkdirSync(dist, { recursive: true });
      for (const name of ["grants.js", "grants.d.ts", "grants.js.map", "grants.test.js"]) writeFileSync(join(dist, name), "export {};");
      expect([...readPackageSource(root, "@acme/kernel").files.keys()]).toEqual(["db/grants.js"]);
      const src = join(root, "node_modules", "plain", "src");
      mkdirSync(src, { recursive: true });
      writeFileSync(join(src, "index.ts"), "export {};");
      expect(readPackageSource(root, "plain")).toMatchObject({ name: "plain", files: new Map([["index.ts", "export {};"]]) });
      const empty = join(root, "node_modules", "nothing");
      mkdirSync(empty, { recursive: true });
      expect(() => readPackageSource(root, "nothing")).toThrow(/has no source directory/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("the deprecated one-rule aliases", () => {
  const files = new Map([
    ["src/a.ts", "export const go = (ports: { effects: { send(x: unknown): void } }) => ports.effects.send(1);\n"],
    ["src/b.ts", "export const mail = (channel: { send(x: unknown): void }) => channel.send(1);\n"],
  ]);
  it("checkOneDispatchPath answers only the DATA-14 findings", () => {
    const verdict = checkOneDispatchPath({ files, allowed: [] });
    expect(verdict.findings.map((finding) => finding.file)).toEqual(["src/a.ts"]);
    expect(verdict.ok).toBe(false);
  });
  it("checkContactDispatchPath answers only the CNT-06 findings", () => {
    const verdict = checkContactDispatchPath({ files, allowed: [] });
    expect(verdict.findings.map((finding) => finding.file)).toEqual(["src/b.ts"]);
  });
});
