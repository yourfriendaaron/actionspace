/**
 * The change read (`CAP-07`, `CAP-29`, `AUD-05`): the one capability that
 * answers which of the resource types a page shows changed since a cursor.
 * Every app registers it from this package, with the types it watches and the
 * store the read runs on; the page then refetches the types it names through
 * its ordinary authenticated reads, so no id, count or field crosses here.
 *
 * The cursor is a transaction-id horizon, not a sequence value: the store
 * answers the marks at or above the cursor and below its own snapshot's xmin,
 * and returns that xmin. Every transaction below it has finished, so a
 * transaction that took its id early and committed late is still ahead of the
 * cursor (`DATA-14`).
 *
 * Like the app's search, the capability has no single `required_scope`: any
 * watched type's read scope admits the call, and the handler asks the store
 * only for the requested types whose scope the caller holds. A type the caller
 * cannot read is left out, never named.
 */

import { z } from "zod";
import type { RegisteredCapability, RestBinding, WatchCapability, WatchedType } from "./descriptor.js";
import type { ChangeMarkReader } from "./ports.js";
import type { Registry } from "./registry.js";
import { defineListChangesCapability } from "./registry.js";

/** `CAP-27`: the resource-type grammar the watch and the input share. */
const RESOURCE_TYPE = /^[a-z][a-z0-9-]*\.[a-z][a-z0-9_]*$/;

/** `DATA-14`: a cursor is a decimal `xid8`, at most its 20 digits. */
const CURSOR = /^(?:0|[1-9][0-9]{0,19})$/;

/** The largest `xid8`, `2^64 - 1`. */
const XID8_MAX = 18446744073709551615n;

/** The most types one call may ask about; a page shows fewer. */
export const MAX_CHANGE_TYPES = 50;

/** The one call's input: the cursor last answered, and the types the page shows. */
export const listChangesInput = z.strictObject({
  /** The cursor the last answer gave; absent asks for the horizon and no type. */
  cursor: z
    .string()
    .max(20)
    .regex(CURSOR, "a cursor is a decimal transaction id")
    .refine(
      (value) => CURSOR.test(value) && BigInt(value) <= XID8_MAX,
      "a cursor is a decimal transaction id below 2^64",
    )
    .optional(),
  types: z
    .array(z.string().max(200).regex(RESOURCE_TYPE, "a resource type is <domain>.<resource>"))
    .min(1)
    .max(MAX_CHANGE_TYPES),
});

/** The answer: the next cursor, and the requested types that changed. */
export const listChangesOutput = z.object({
  cursor: z.string(),
  changed: z.array(z.string()),
});

export type ListChangesInput = z.infer<typeof listChangesInput>;
export type ListChangesOutput = z.infer<typeof listChangesOutput>;

export interface DefineListChangesOptions {
  /**
   * The types the app's pages show, each with the `required_scope` of a read
   * capability on it. `define()` refuses an entry that names no such scope, so
   * the list capabilities are registered before this call.
   */
  readonly watch: readonly WatchedType[];
  /** The marks' read side, usually runtime-pg's `createPgChangeMarks`. */
  readonly changes: ChangeMarkReader;
  /** Default `GET /v1/changes` (`API-04`). */
  readonly rest?: RestBinding;
  /** Default the process registry. */
  readonly registry?: Registry;
}

/**
 * Defines and registers the app's change read (`CAP-29`), in the changes
 * domain: a caller holding any watched type's read scope is admitted, and the
 * answer names only the requested types whose scope they hold. It is a
 * high-frequency read of the mark table, so it declares `data_class:
 * "internal"` and `audit: "none"` (`AUD-05`, `CAP-16`).
 *
 * It is offered on `rest` alone, at `GET /v1/changes`, and never on `mcp` or
 * `cli`: an agent or an operator has no page to keep current, and the design
 * system's live layer polls it over REST (`CAP-15`(d)). An app that registers
 * it names the capability, `CAP-15` and the letter in its README.
 */
export function defineListChanges(options: DefineListChangesOptions): RegisteredCapability<typeof listChangesInput, typeof listChangesOutput> {
  if (typeof options.changes?.read !== "function") {
    throw new Error("defineListChanges: the change-mark store's read side is bound (CAP-29).");
  }
  const watch = options.watch.map((type): WatchedType => ({
    resource_type: type.resource_type,
    read_scope: type.read_scope,
  }));
  const changes = options.changes;
  const capability: WatchCapability<typeof listChangesInput, typeof listChangesOutput> = {
    name: "list_changes",
    title: "List changes",
    summary:
      "Which of the resource types a page shows changed since a cursor. Answers the next cursor and the " +
      "requested types that changed, never an id, a count or a field; a type the caller's scopes do not " +
      "cover is left out. Call it with no cursor for the current horizon, then with the cursor it gave.",
    side_effects: ["read"],
    data_class: "internal",
    audit: "none",
    resource_type: "changes.change",
    watch: { types: watch },
    rest: options.rest ?? { method: "GET", path: "/v1/changes" },
    surfaces: ["rest"],
    input: listChangesInput,
    output: listChangesOutput,
    handler: async (input, ctx) => {
      // `CAP-29`: only a requested type whose watched read scope the caller holds is asked for.
      const asked = new Set(input.types);
      const readable = watch
        .filter((type) => asked.has(type.resource_type) && ctx.scopes.includes(type.read_scope))
        .map((type) => type.resource_type);
      const page = await changes.read(
        { handle: ctx.db },
        {
          ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
          types: readable,
        },
      );
      // Fail closed on a store that answers a type nobody asked for.
      const allowed = new Set<string>(readable);
      const changed = [...new Set(page.changed)].filter((type) => allowed.has(type)).sort();
      return { cursor: page.cursor, changed };
    },
  };
  return defineListChangesCapability(capability, options.registry);
}
