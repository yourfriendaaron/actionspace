/**
 * runtime-pg's trigger, timer and agent-task stores on a real server keep what
 * agent-runtime's in-memory stores keep: both run the one contract suite. A
 * Pg store that stops satisfying agent-runtime's `TriggerStore`, `TimerStore`
 * or `TranscriptStore` fails the typecheck where it is returned below.
 */
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll } from "vitest";
import { describeStoreContract } from "../../../agent-runtime/test/support/store-contract.js";
import type { ContractStores } from "../../../agent-runtime/test/support/store-contract.js";
import { agentTasksTables, createPgAgentTaskStore, createPgAgentTimerStore, createPgAgentTriggerStore, renderAgentTasksMigration } from "../../src/index.js";
import type { IsolatedDatabase } from "../../src/test-support/index.js";
import { createPooledDb } from "./support.js";

const suffix = randomBytes(4).toString("hex");
const schemas: string[] = [];
let db: IsolatedDatabase;

beforeAll(async () => {
  db = await createPooledDb(2);
});

afterAll(async () => {
  for (const schema of schemas) await db.raw(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await db?.close();
});

describeStoreContract("PostgreSQL", async (): Promise<ContractStores> => {
  const schema = `agt_parity_${suffix}_${schemas.length}`;
  schemas.push(schema);
  for (const statement of renderAgentTasksMigration({ schema }).split("--> statement-breakpoint")) await db.raw(statement);
  const config = { db: db.client, tables: agentTasksTables(schema) };
  return { triggers: createPgAgentTriggerStore(config), timers: createPgAgentTimerStore(config), tasks: createPgAgentTaskStore(config) };
});
