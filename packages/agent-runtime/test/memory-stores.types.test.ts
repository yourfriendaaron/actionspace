/**
 * The memory task store requires `execution_profile`, as the port and the
 * Postgres store do (`SEC-31b`): a create without it fails the typecheck
 * (`tsc -p tsconfig.test.json`), not at run time.
 */
import { describe, expect, it } from "vitest";
import type { ExecutionProfile } from "@yourfriendaaron/capability";
import { createMemoryAgentTaskStore } from "../src/memory-stores.js";

const PROFILE: ExecutionProfile = { native_tools: [], network: [], credential_destinations: [], storage: [], retention_days: 0 };

const base = {
  task_id: "task_1",
  agent_sub: "agent_1",
  definition_hash: "hash",
  mode: "on_request" as const,
  envelope_id: "env_1",
  requester_sub: "user_1",
  trigger_id: "trg_1",
  plan: "plan",
};

describe("the memory agent task store's create (SEC-31b)", () => {
  it("requires execution_profile", async () => {
    const store = createMemoryAgentTaskStore();
    // @ts-expect-error execution_profile is required
    await store.create(base);
    await store.create({ ...base, task_id: "task_2", execution_profile: PROFILE });
    expect(store.tasks.get("task_2")?.execution_profile).toBe(PROFILE);
  });
});
