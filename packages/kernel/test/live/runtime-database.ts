/**
 * A kernel pool over an isolated database whose every connection runs as the
 * runtime role (`DATA-05b`), for the live suites that drive the kernel's own
 * transactions.
 */

import type { IsolatedDatabase } from "@yourfriendaaron/runtime-pg/test-support";
import type { KernelDatabase } from "../../src/db-client.js";

export function runtimeDatabase(isolated: IsolatedDatabase, role: string): KernelDatabase {
  return {
    query: async (text, values) => {
      const connection = await isolated.connect();
      try {
        await connection.query(`SET ROLE ${role}`);
        return await connection.query(text, values);
      } finally {
        await connection.query("RESET ROLE").catch(() => undefined);
        await connection.release();
      }
    },
    connect: async () => {
      const connection = await isolated.connect();
      await connection.query(`SET ROLE ${role}`);
      return {
        client: { query: (text: string, values?: readonly unknown[]) => connection.query(text, values) },
        release: async () => {
          await connection.query("RESET ROLE").catch(() => undefined);
          await connection.release();
        },
      };
    },
  };
}
