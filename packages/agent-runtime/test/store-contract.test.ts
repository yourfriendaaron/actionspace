import { createMemoryAgentTaskStore, createMemoryTimerStore, createMemoryTriggerStore } from "../src/memory-stores.js";
import { describeStoreContract } from "./support/store-contract.js";

describeStoreContract("memory", async () => ({
  triggers: createMemoryTriggerStore(),
  timers: createMemoryTimerStore(),
  tasks: createMemoryAgentTaskStore(),
}));
