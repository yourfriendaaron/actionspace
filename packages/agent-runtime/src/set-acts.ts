/**
 * `MCP-32`: an app's acts over a set, as the act activity and the eval
 * runner apply them. Each names its source, a list capability on the agent
 * act surface; a source read's place in its set is a digest keyed with the
 * app's `set_key`, so the workflow history holds no confirmable copy of the
 * model's list input (`ARCH-21c`): an erased record's text cannot be checked
 * against it without the app's secret.
 */
import { createHmac } from "node:crypto";
import { CURSOR_KEY_MIN_BYTES, canonicalize, isListOutput } from "@yourfriendaaron/capability";
import type { CursorKey, Registry } from "@yourfriendaaron/capability";
import { AGENT_ACT_SURFACE } from "./harness.js";

/** An app's acts over a set: each act by capability name, with the list capability whose read names the set. */
export type SetActs = Readonly<Record<string, string>>;

/** The list capability the act reads its set from, or `undefined` for an act over no set. */
export function setSourceOf(setActs: SetActs | undefined, act: string): string | undefined {
  return setActs !== undefined && Object.hasOwn(setActs, act) ? setActs[act] : undefined;
}

/** Whether the capability is the source of any act over a set: only its reads are placed in a set. */
export function isSetSource(setActs: SetActs | undefined, capability: string): boolean {
  return setActs !== undefined && Object.values(setActs).includes(capability);
}

/**
 * Refuses a declaration the guard cannot hold, naming `where` it was given:
 * an act or source off the agent act surface, a source whose output is not
 * a list, an act that is its own source, and, where `key` is asked for, a
 * missing or short `set_key`.
 */
export function checkSetActs(args: { registry: Registry; set_acts: SetActs | undefined; set_key?: CursorKey | undefined; requires_key: boolean; where: string }): void {
  const entries = Object.entries(args.set_acts ?? {});
  for (const [act, source] of entries) {
    if (act === source) throw new Error(`${args.where}: set_acts names ${act} as the set it acts over itself; an act over a set reads it through another capability (MCP-32).`);
    if (args.registry.find(AGENT_ACT_SURFACE, act) === undefined) {
      throw new Error(`${args.where}: set_acts names ${act} as an act over a set, and no capability of that name is on the agent act surface (MCP-32).`);
    }
    const read = args.registry.find(AGENT_ACT_SURFACE, source);
    if (read === undefined) {
      throw new Error(`${args.where}: set_acts names ${source} as the set ${act} acts over, and no capability of that name is on the agent act surface (MCP-32).`);
    }
    if (!isListOutput(read.output)) {
      throw new Error(`${args.where}: set_acts names ${source} as the set ${act} acts over, and its output is not a list (listOutput, searchOutput or continuationOutput) (MCP-32).`);
    }
  }
  if (!args.requires_key || entries.length === 0) return;
  const bytes = args.set_key === undefined ? 0 : typeof args.set_key === "string" ? Buffer.byteLength(args.set_key, "utf8") : args.set_key.byteLength;
  if (bytes < CURSOR_KEY_MIN_BYTES) {
    throw new Error(
      `${args.where}: set_acts is declared and set_key is ${args.set_key === undefined ? "absent" : `${String(bytes)} bytes`}; it is a secret of at least ${String(CURSOR_KEY_MIN_BYTES)} bytes from the app's secret store, which keys the set digests the workflow history holds (MCP-32, ARCH-21c).`,
    );
  }
}

/** What the set digest binds before the value, so no other HMAC under the same key (the cursor MAC's among them) yields one. */
export const SET_DIGEST_CONTEXT = "actionspace.listset.v1.";

/** The set digest under the app's key: HMAC-SHA256 over its context and the value's canonical JSON. */
export function setDigest(key: CursorKey): (value: unknown) => string {
  const bytes = typeof key === "string" ? Buffer.from(key, "utf8") : Buffer.from(key);
  return (value) => createHmac("sha256", bytes).update(SET_DIGEST_CONTEXT).update(canonicalize(value)).digest("hex");
}
