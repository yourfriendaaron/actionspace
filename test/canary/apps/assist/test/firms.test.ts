/**
 * assist's erasure path through the one pipeline on the memory ports: erasing
 * a firm removes it and chains the domain's derived erasure, which asks the
 * transcript store to remove the rows that read the firm, by id or with every
 * firm (`DATA-20a`).
 */
import { expect, it } from "vitest";
import { createInvoker, createMemoryLineageStore } from "@yourfriendaaron/capability";
import type { LineageEntry } from "@yourfriendaaron/capability";
import { buildAuthzContext, memoryRuntimePorts } from "@yourfriendaaron/capability/testing";
import { FIRM, SCOPES, createAssistRegistry } from "../src/capabilities/assist/firms.js";
import type { AssistStore } from "../src/capabilities/assist/firms.js";

it("erases a firm and chains the derived erasure to its transcript rows", async () => {
  const { ports } = memoryRuntimePorts({ app: "assist" });
  const store: AssistStore = { firms: new Map([["firm_1", "Acme"]]), notes: new Map() };
  const asked: (readonly LineageEntry[])[] = [];
  const registry = createAssistRegistry(store, {
    lineage: createMemoryLineageStore(),
    transcripts: {
      removeDerivedFrom: async ({ sources }) => {
        asked.push(sources);
        return 0;
      },
    },
  });
  const operator = buildAuthzContext({
    principal: { sub: "usr_admin", type: "user" },
    acting_for: { sub: "usr_admin", type: "user" },
    roles: [],
    scopes: Object.values(SCOPES),
    claims: "fresh",
    token: { jti: "tok_admin", iss: "https://kernel.canary.test", aud: "assist", exp: 4102444800 },
  });
  const erase = registry.get("erase_firm");
  if (erase === undefined) throw new Error("assist registers erase_firm");

  await createInvoker(ports)(erase, { id: "firm_1" }, operator, { correlation_id: "cor_1", request_id: "req_1", surface: "job" });

  expect(store.firms.has("firm_1")).toBe(false);
  // The firm by id, and the firm type as a whole, since a transcript that read every firm read this one too.
  expect(asked).toHaveLength(1);
  expect(asked[0]).toHaveLength(2);
  expect(asked[0]).toEqual(expect.arrayContaining([{ resource_type: FIRM, id: "firm_1" }, { resource_type: FIRM, id: "*" }]));
});
