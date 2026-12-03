/**
 * as-vuf.6, `DATA-26`: a generated document, HTML only, on a throwaway `crm`
 * domain whose letters are generated from a firm.
 * - every slot value reaches the HTML escaped as element text, an external
 *   slot inside `<aside data-agent-drafted>`, for the payloads the ship floor
 *   names, in recorded and external slots;
 * - a slot in an attribute, a URL, `<script>` or `<style>` fails
 *   `defineDocumentTemplate`, and `render` receives escaped fragments only;
 * - one fill renders byte-identical output on every run;
 * - generating stores the object under a fresh key and the row `ready` after
 *   the server's sniff, with no link and no scan, and lineage to its sources;
 *   a replay with the same operation id generates nothing new (`CAP-23`);
 * - the type registers as derived, and its remover removes the row and
 *   stages the object's deletion. The live tier holds SQL, row-level security,
 *   the rolled-back unit and the prune (`runtime-pg/test/live/files.test.ts`).
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  AGENT_DRAFTED_LABEL,
  LEARNING_FAILURE_STATES,
  LearningRefused,
  Registry,
  SERVER_RENDERED_SCAN,
  createInvoker,
  createMemoryLineageStore,
  defineDocumentTemplate,
  defineGeneratedDocuments,
  escapeElementText,
  html,
  isObjectKey,
  removeDerived,
} from "../src/index.js";
import type {
  DocumentFileKind,
  DocumentSlots,
  EscapedFragment,
  ExternalEffect,
  GeneratedDocumentFiles,
  GeneratedFileInput,
  InvocationContext,
  Logger,
  RegisteredCapability,
} from "../src/index.js";
import { captureLogger, createFakeObjectStore } from "../src/testing.js";
import { descriptor, meta, testContext, testPorts } from "./helpers.js";

const PAYLOADS = ["<script>alert(1)</script>", '"><img src=x onerror=alert(1)>', "</aside><script>alert(2)</script>", "a < b"] as const;

const LETTER_FILE: DocumentFileKind = {
  name: "firm_letter",
  resource_type: "crm.firm",
  max_bytes: 64 * 1024,
  scan: SERVER_RENDERED_SCAN,
  data_class: "internal",
};

const SLOTS = { firm_name: { kind: "recorded", field: "name" }, body: { kind: "external" } } as const;

const letter = () =>
  defineDocumentTemplate({
    name: "firm_letter",
    file_kind: LETTER_FILE,
    slots: SLOTS,
    render: (s) => html`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Letter</title></head>
<body><h1>${s.firm_name}</h1>${s.body}<p>Kind regards</p></body></html>
`,
  });

const FIRM = { resource_type: "crm.firm", id: "frm_01" } as const;
const fillOf = (name: string, body: string) => ({ firm_name: { source: FIRM, record: { name } }, body });

/** The markup with every escaped payload taken out: nothing of a payload may remain as markup. */
const strip = (doc: string, payload: string): string => doc.split(escapeElementText(payload)).join("");

describe("escaping (DATA-26)", () => {
  it("escapes & < > \" ' as element text, once, with one escaper", () => {
    expect(escapeElementText(`&<>"'`)).toBe("&amp;&lt;&gt;&quot;&#39;");
    expect(escapeElementText("a\u0000b")).toBe("a�b");
  });

  for (const payload of PAYLOADS) {
    it(`renders ${JSON.stringify(payload)} as text in a recorded and an external slot`, () => {
      const doc = letter().render(fillOf(payload, payload));
      const escaped = escapeElementText(payload);
      expect(doc).toContain(`<h1>${escaped}</h1>`);
      expect(doc).toContain(
        `<aside data-agent-drafted><p>${AGENT_DRAFTED_LABEL}</p><div style="white-space: pre-line">${escaped}</div></aside>`,
      );
      expect(doc).not.toContain(payload);
      const rest = strip(doc, payload);
      expect(rest).not.toMatch(/<script|<img|onerror/i);
      // The agent's text closes no aside: the one closer is the core's.
      expect(rest.match(/<\/aside>/g)).toHaveLength(1);
    });
  }
});

/** The one slot every probe template declares. */
type Probe = { readonly v: EscapedFragment };

describe("the static markup (DATA-26)", () => {
  const define = (render: (s: Probe) => ReturnType<typeof html>, slots: DocumentSlots = { v: { kind: "external" } }) => () =>
    defineDocumentTemplate({ name: "probe", file_kind: LETTER_FILE, slots, render: render as never });

  it("fails definition for a slot in an attribute, a URL, <script>, <style> or anywhere but element text", () => {
    const refused: [string, (s: Probe) => ReturnType<typeof html>][] = [
      ["attribute", (s) => html`<!doctype html><p title="${s.v}">x</p>`],
      ["unquoted attribute", (s) => html`<!doctype html><p class=${s.v}>x</p>`],
      ["URL", (s) => html`<!doctype html><a href="https://example.com/${s.v}">x</a>`],
      ["event handler", (s) => html`<!doctype html><p onclick='${s.v}'>x</p>`],
      ["tag name", (s) => html`<!doctype html><${s.v}>x</p>`],
      ["script", (s) => html`<!doctype html><script>var x = "${s.v}";</script>`],
      ["style", (s) => html`<!doctype html><style>p { content: "${s.v}" }</style>`],
      ["style in svg", (s) => html`<!doctype html><svg><style>${s.v}</style></svg>`],
      ["textarea", (s) => html`<!doctype html><textarea>${s.v}</textarea>`],
      ["comment", (s) => html`<!doctype html><!-- ${s.v} -->`],
      ["after a quoted attribute holding a '>'", (s) => html`<!doctype html><p a=x'y title="z'>${s.v}">x</p>`],
      ["unclosed tag", (s) => html`<!doctype html><p>${s.v}<p class="x`],
    ];
    for (const [what, render] of refused) expect(define(render), what).toThrow(/element text|ends inside/);
  });

  it("fails definition for a document that does not open with <!doctype html>, and for a bad file kind or slot", () => {
    expect(define((s) => html`<html><body>${s.v}</body></html>`)).toThrow(/<!doctype html>/);
    expect(() =>
      defineDocumentTemplate({ name: "probe", file_kind: { ...LETTER_FILE, scan: { scanner: "clam" } } as never, slots: {}, render: () => html`<!doctype html>` }),
    ).toThrow(/server-rendered/);
    expect(() =>
      defineDocumentTemplate({ name: "probe", file_kind: { ...LETTER_FILE, content_types: ["text/plain"] } as never, slots: {}, render: () => html`<!doctype html>` }),
    ).toThrow(/content_types/);
    expect(define((s) => html`<!doctype html>${s.v}`, { v: { kind: "recorded" } as never })).toThrow(/recorded/);
    expect(define(() => "<!doctype html>" as never)).toThrow(/html tag/);
  });

  it("passes element text in every element a slot may sit in", () => {
    expect(define((s) => html`<!doctype html><div><p>A &lt; ${s.v}</p><ul><li><a href="/x">${s.v}</a></li></ul><br>${s.v}</div>`)).not.toThrow();
    expect(define((s) => html`<!doctype html><script>let a = "</p>";</script><p>${s.v}</p>`)).not.toThrow();
  });

  it("gives render escaped fragments only, and html places nothing else", () => {
    const seen: unknown[] = [];
    const template = defineDocumentTemplate({
      name: "probe",
      file_kind: LETTER_FILE,
      slots: SLOTS,
      render: (s) => {
        seen.push(s);
        return html`<!doctype html><p>${s.firm_name}</p>${s.body}`;
      },
    });
    template.render(fillOf(PAYLOADS[0], PAYLOADS[1]));
    const given = seen.at(-1) as Record<string, unknown>;
    for (const value of Object.values(given)) {
      expect(typeof value).toBe("object");
      expect(Object.keys(value as object)).toEqual([]);
      expect(String(value)).not.toContain("<");
    }
    expect(() => html`<!doctype html><p>${"<script>" as unknown as EscapedFragment}</p>`).toThrow(/escaped fragments/);
    const forged = Object.assign([`<!doctype html><p title="`, `"></p>`], { raw: [] });
    expect(() => html(forged as unknown as TemplateStringsArray, given["body"] as EscapedFragment)).toThrow(/template-literal/);
  });
});

describe("determinism (DATA-26)", () => {
  it("renders byte-identical output for one fill, across runs and definitions", () => {
    const encode = (doc: string) => Array.from(new TextEncoder().encode(doc));
    const fill = fillOf("Acme & Sons", "Line one.\nLine two, 'quoted'.");
    const first = encode(letter().render(fill));
    expect(encode(letter().render(fill))).toEqual(first);
    const again = letter();
    expect(encode(again.render(fill))).toEqual(first);
    expect(encode(again.render(fill))).toEqual(first);
  });
});

/** The files table as the runtime-pg queries keep it. */
function memoryFiles(): GeneratedDocumentFiles & { rows: Map<string, GeneratedFileInput & { state: string; sniffed_content_type: string }> } {
  const rows = new Map<string, GeneratedFileInput & { state: string; sniffed_content_type: string }>();
  return {
    rows,
    writeGenerated: async (_tx, input) => {
      rows.set(input.id, { ...input, state: "ready", sniffed_content_type: input.declared_content_type });
      return { id: input.id };
    },
    erase: async (_tx, target) => {
      const row = rows.get(target.id);
      if (row === undefined) return { erased: 0, object_keys: [] };
      rows.delete(target.id);
      return { erased: 1, object_keys: [row.object_key] };
    },
  };
}

type StoreFetch = (url: string, init: RequestInit) => Promise<Response>;

function harness(options: { fetch?: (store: ReturnType<typeof createFakeObjectStore>) => StoreFetch; deadline_ms?: number; logger?: Logger } = {}) {
  const store = createFakeObjectStore();
  const files = memoryFiles();
  const lineage = createMemoryLineageStore();
  const registry = new Registry();
  let next = 0;
  const documents = defineGeneratedDocuments(registry, {
    domain: "crm",
    resource_type: "crm.letter",
    data_class: "internal",
    files,
    store,
    lineage,
    fetch: options.fetch?.(store) ?? ((url, init) => store.fetch(url, init)),
    ...(options.deadline_ms === undefined ? {} : { deadline_ms: options.deadline_ms }),
    logger: options.logger ?? captureLogger(),
    object_deletion: (key) => ({ provider: "object_store", target: key, idempotency_key: `delete_${key}` }),
    new_id: () => `fil_${String(++next).padStart(4, "0")}`,
  });
  const template = letter();
  // The firm is one of the app's records, so a letter may be derived from it.
  registry.define(
    descriptor({ name: "read_firm", audit_action: "crm.read_firm", side_effects: ["read"], idempotency: undefined, concurrency: undefined, reversal: undefined, rest: undefined, surfaces: ["job"] } as unknown as Parameters<typeof descriptor>[0]),
  );
  const generateLetter = registry.define(
    descriptor({
      name: "generate_letter",
      title: "Write a letter to a firm",
      summary: "Write a letter to a firm from its record and a drafted body, and store it as a file on the firm.",
      audit_action: "crm.generate_letter",
      resource_id_path: "firm_id",
      // `generate` answers the lineage refusals, so the capability declares them (`CAP-21`).
      failure_states: [...LEARNING_FAILURE_STATES],
      surfaces: ["rest", "cli"],
      rest: { method: "POST", path: "/v1/firms/{firm_id}/letters", success: 201 },
      input: z.strictObject({ firm_id: z.string().max(40), body: z.string().max(4000) }),
      output: z.object({ file_id: z.string() }),
      handler: async (input: unknown, ctx: InvocationContext) => {
        const { firm_id, body } = input as { firm_id: string; body: string };
        return documents.generate(ctx, template, { governing_id: firm_id, fill: { firm_name: { source: { resource_type: "crm.firm", id: firm_id }, record: { name: "Acme <Sons>" } }, body } });
      },
    }),
  ) as unknown as RegisteredCapability;
  const { ports } = testPorts({ lineage });
  const invoke = createInvoker(ports, { registry });
  const call = (input: unknown, key: string) =>
    invoke(generateLetter, input, testContext({ scopes: ["crm:firm.create"] }), { ...meta, idempotency_key: key }) as Promise<Record<string, unknown>>;
  return { store, files, lineage, registry, documents, template, call };
}

describe("generating a document (DATA-26, DATA-23, CAP-23)", () => {
  it("puts the object under a fresh key and writes the row ready after the server's sniff, with no link and no scan", async () => {
    const h = harness();
    const out = await h.call({ firm_id: "frm_01", body: PAYLOADS[2] }, "op_1");
    expect(out).toEqual({ file_id: "fil_0001" });
    expect(JSON.stringify(out)).not.toMatch(/https?:|grant=/);
    const row = h.files.rows.get("fil_0001");
    expect(row).toMatchObject({
      governing: { type: "crm.firm", id: "frm_01" },
      declared_content_type: "text/html",
      sniffed_content_type: "text/html",
      state: "ready",
      filename: "firm_letter.html",
      data_class: "internal",
    });
    expect(isObjectKey(row?.object_key)).toBe(true);
    expect(row?.object_key.startsWith("crm/")).toBe(true);
    expect(h.template.file_kind.scan).toEqual({ none: true, reason: "server-rendered" });
    const stored = await h.store.readRange(row?.object_key as string, { offset: 0, length: 64 * 1024 });
    expect(new TextDecoder().decode(stored as Uint8Array)).toBe(h.template.render(fillOf("Acme <Sons>", PAYLOADS[2])));
    expect(row?.byte_size).toBe(stored?.length);

    await h.call({ firm_id: "frm_01", body: "Another." }, "op_2");
    const keys = [...h.files.rows.values()].map((file) => file.object_key);
    expect(new Set(keys).size).toBe(2);
    expect(h.store.keys().sort()).toEqual([...keys].sort());
  });

  it("fails the PUT to a stalled store within its deadline and writes no row (ARCH-21b)", async () => {
    const log = captureLogger();
    const h = harness({ fetch: () => () => new Promise<Response>(() => undefined), deadline_ms: 50, logger: log });
    // real time: the 50 ms deadline cuts a stall that never answers off, and the bound is forty times it.
    const started = Date.now();
    await expect(h.call({ firm_id: "frm_01", body: "Hello." }, "op_stall")).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(h.files.rows.size).toBe(0);
    // The stalled attempt spends the budget, which is the deadline, so it is not retried.
    expect(log.events("outbound_call_failed").map((line) => line.fields)).toEqual([
      expect.objectContaining({ method: "PUT", target: "object_store", reason: "timeout", will_retry: false }),
    ]);
  });

  it("retries a PUT the store answers 503 once, and stores the document", async () => {
    const log = captureLogger();
    let puts = 0;
    const h = harness({
      fetch: (store) => (url, init) => {
        puts += 1;
        return puts === 1 ? Promise.resolve(new Response(null, { status: 503 })) : store.fetch(url, init);
      },
      logger: log,
    });
    expect(await h.call({ firm_id: "frm_01", body: "Hello." }, "op_retry")).toEqual({ file_id: "fil_0001" });
    expect(puts).toBe(2);
    expect(h.files.rows.get("fil_0001")?.state).toBe("ready");
    expect(log.events("outbound_call_failed").map((line) => line.fields)).toEqual([
      expect.objectContaining({ method: "PUT", target: "object_store", reason: "status", status: 503, will_retry: true }),
    ]);
  });

  it("writes lineage to ctx.lineage, the recorded slots' sources and the governing record", async () => {
    const h = harness();
    const ctx = { db: {}, lineage: Object.freeze([{ resource_type: "crm.firm", id: "frm_09" }]) } as Pick<InvocationContext, "db" | "lineage">;
    const { file_id } = await h.documents.generate(ctx, h.template, {
      governing_id: "frm_01",
      fill: { firm_name: { source: { resource_type: "crm.firm", id: "frm_02" }, record: { name: "Acme" } }, body: "Hi" },
    });
    const rows = h.lineage.rows("crm").filter((row) => row.record_id === file_id);
    expect(rows.map((row) => `${row.record_type}:${row.source_type}:${row.source_id}`).sort()).toEqual([
      "crm.letter:crm.firm:frm_01",
      "crm.letter:crm.firm:frm_02",
      "crm.letter:crm.firm:frm_09",
    ]);
  });

  it("refuses a source of another app before anything is stored, as a learning write is, the code declared in failure_states", async () => {
    const h = harness();
    // The capability declares the code its refusal answers (`CAP-21`).
    expect(h.registry.get("generate_letter")?.failure_states.map((state) => state.code)).toEqual([
      "class_exceeded",
      "cross_app",
      "lineage_unnamed",
    ]);
    const ctx = { db: {}, lineage: Object.freeze([{ resource_type: "hr.person", id: "per_01" }]) } as Pick<InvocationContext, "db" | "lineage">;
    await expect(h.documents.generate(ctx, h.template, { governing_id: "frm_01", fill: fillOf("Acme", "Hi") })).rejects.toBeInstanceOf(LearningRefused);
    expect(h.store.keys()).toEqual([]);
    expect(h.files.rows.size).toBe(0);
  });

  it("generates nothing new on a replay with the same operation id", async () => {
    const h = harness();
    const first = await h.call({ firm_id: "frm_01", body: "Hello." }, "op_same");
    const again = await h.call({ firm_id: "frm_01", body: "Hello." }, "op_same");
    expect(again).toEqual(first);
    expect(h.files.rows.size).toBe(1);
    expect(h.store.keys()).toHaveLength(1);
    expect(h.lineage.rows("crm").filter((row) => row.record_id === first["file_id"])).toEqual([
      { record_type: "crm.letter", record_id: first["file_id"], source_type: "crm.firm", source_id: "frm_01" },
    ]);
  });
});

describe("the generated-document type (DATA-25, DATA-20a)", () => {
  it("registers through registerDerivedType, and its remover removes the row and stages the object's deletion", async () => {
    const h = harness();
    expect(h.registry.derivedType("crm.letter")).toEqual({ domain: "crm", resource_type: "crm.letter", data_class: "internal", generated_document: true });
    const { file_id } = await h.call({ firm_id: "frm_01", body: "Hello." }, "op_erase");
    const key = h.files.rows.get(file_id as string)?.object_key;
    const dispatched: ExternalEffect[] = [];
    const ctx = { db: {}, lineage: [], dispatch: async (effect: ExternalEffect) => void dispatched.push(effect) } as unknown as InvocationContext;
    const removed = await removeDerived(ctx, { registry: h.registry, store: h.lineage, domain: "crm", erased: [FIRM] });
    expect(removed).toEqual([{ resource_type: "crm.letter", removed: 1 }]);
    expect(h.files.rows.size).toBe(0);
    expect(dispatched).toEqual([{ provider: "object_store", target: key, idempotency_key: `delete_${String(key)}` }]);
    expect(h.lineage.rows("crm")).toEqual([]);
    // Staged, not sent: the object stays until the effect runs after commit.
    expect(h.store.keys()).toEqual([key]);
  });
});
