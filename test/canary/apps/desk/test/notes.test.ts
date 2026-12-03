/**
 * desk's capabilities through the one pipeline on the memory ports: a note
 * written is listed and marks its type changed, a tone is learned with no
 * lineage, and an erased note is gone.
 */
import { describe, expect, it } from "vitest";
import { createInvoker } from "@yourfriendaaron/capability";
import { buildAuthzContext, memoryRuntimePorts } from "@yourfriendaaron/capability/testing";
import { NOTE, SCOPES, createDeskRegistry } from "../src/capabilities/desk/notes.js";
import type { DeskStore } from "../src/capabilities/desk/notes.js";

function desk() {
  const { ports } = memoryRuntimePorts({ app: "desk" });
  const changes = ports.changeMarks;
  if (changes === undefined) throw new Error("the memory ports carry change marks");
  const store: DeskStore = { notes: new Map(), tones: new Map() };
  const registry = createDeskRegistry(changes, store);
  const invoke = createInvoker(ports);
  const member = buildAuthzContext({
    principal: { sub: "usr_member", type: "user" },
    acting_for: { sub: "usr_member", type: "user" },
    roles: [],
    scopes: Object.values(SCOPES),
    claims: "fresh",
    token: { jti: "tok_member", iss: "https://kernel.canary.test", aud: "desk", exp: 4102444800 },
  });
  let n = 0;
  const call = (name: string, input: unknown, surface: "rest" | "job" = "rest") => {
    const cap = registry.get(name);
    if (cap === undefined) throw new Error(`desk registers ${name}`);
    n += 1;
    return invoke(cap, input, member, { correlation_id: `cor_${String(n)}`, request_id: `req_${String(n)}`, surface, idempotency_key: `key_${String(n)}` });
  };
  return { call, store };
}

describe("desk", () => {
  it("lists a recorded note and reports its type changed since the cursor", async () => {
    const { call } = desk();
    const start = (await call("list_changes", { types: [NOTE] })) as { cursor: string };
    const note = (await call("record_note", { text: "call the bank" })) as { id: string };
    const list = (await call("list_notes", {})) as { items: { id: string; text: string }[] };
    expect(list.items).toEqual([{ id: note.id, text: "call the bank" }]);
    const changed = (await call("list_changes", { types: [NOTE], cursor: start.cursor })) as { changed: string[] };
    expect(changed.changed).toEqual([NOTE]);
  });

  it("learns a tone with no agent and no lineage", async () => {
    const { call, store } = desk();
    await call("learn_tone", { member: "usr_member", tone: "brief" }, "job");
    expect(store.tones.get("usr_member")).toBe("brief");
  });

  it("erases a note for good", async () => {
    const { call, store } = desk();
    const note = (await call("record_note", { text: "to go" })) as { id: string };
    await call("erase_note", { id: note.id });
    expect(store.notes.has(note.id)).toBe(false);
  });
});
