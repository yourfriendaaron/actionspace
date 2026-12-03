/**
 * The kernel's database interface: runtime-pg's transactions under the names
 * the kernel's modules use (`ARCH-10`). `SqlClient` is the minimal query shape
 * both `pg` and a test fixture satisfy; `KernelDatabase` lends one connection
 * per unit of work (`ARCH-21`). This module imports no driver.
 */

export { beginTransaction, enclosedIn, inTransaction } from "@yourfriendaaron/runtime-pg";
export type {
  HeldConnection as KernelConnection,
  PgDatabase as KernelDatabase,
  PgTransaction as KernelTransaction,
  Queryable as SqlClient,
} from "@yourfriendaaron/runtime-pg";
