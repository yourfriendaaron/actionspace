/**
 * The kernel's `DomainHandles`: one connection per invocation (`DATA-05`, `AUD-10`).
 *
 * A unit opens at `begin`, so units on one enclosing connection (`enclosedIn`)
 * take their savepoints in the order they began. `read_only` is ignored and
 * reported `false`: the kernel has one runtime role and no read-only grant to
 * select, so the handle can always write.
 */

import type { DomainHandles } from "@yourfriendaaron/capability";
import { connectionsOf, createPgDomainHandles } from "@yourfriendaaron/runtime-pg";
import type { KernelDatabase } from "../../db-client.js";

export function createKernelHandles(db: KernelDatabase): DomainHandles {
  // Never selects a grant: one schema, one role (`ARCH-02`).
  return createPgDomainHandles({ connect: connectionsOf(db), openAt: "begin", readOnly: "ignored" });
}
