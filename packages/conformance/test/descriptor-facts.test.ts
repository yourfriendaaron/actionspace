/**
 * `capability-descriptor-complete` holds its own copies of the descriptor
 * facts it checks, since the pack depends on nothing in
 * `@yourfriendaaron/capability`: the data class ladder (`CAP-16`), who confirms
 * (`CAP-15`), the side effects that keep a capability off `mcp` (`MCP-15`)
 * and the fields a descriptor cannot omit (`CAP-05`). Each copy is held here
 * to the runtime's by what the rule reports on a literal, so a fact added to
 * the runtime and not the rule fails here. The runtime is read by relative
 * path, as `capability-snapshot.test.ts` reads it.
 */

import tsParser from "@typescript-eslint/parser";
import { Linter } from "eslint";
import type { ESLint } from "eslint";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { CONFIRMATIONS, SIDE_EFFECTS, SURFACE_FACTS } from "../../capability/src/descriptor.js";
import { DATA_CLASS_ORDER } from "../../capability/src/data-class.js";
import { assertDescriptorComplete } from "../../capability/src/registry.js";
import type { Capability } from "../../capability/src/descriptor.js";
import plugin from "../src/eslint/index.js";

const RULE = "actionspace/capability-descriptor-complete";

function lint(code: string): Linter.LintMessage[] {
  return new Linter({ configType: "flat", cwd: "/repo" }).verify(
    code,
    {
      files: ["**/*.ts"],
      languageOptions: { parser: tsParser },
      plugins: { actionspace: plugin as unknown as ESLint.Plugin },
      rules: { [RULE]: "error" },
    },
    "/repo/apps/crm/src/capabilities/firm.ts",
  );
}

/** A complete read descriptor at a call site, with `fields` written over its own. */
function literal(fields: Record<string, string>): string {
  const all: Record<string, string> = {
    name: '"list_firms"',
    title: '"List firms"',
    summary: '"List the firms."',
    required_scope: "SCOPES.CRM_READ",
    side_effects: '["read"]',
    data_class: '"internal"',
    resource_type: '"crm.firm"',
    input: "z.strictObject({})",
    output: "z.object({ count: z.number() })",
    ...fields,
  };
  const body = Object.entries(all)
    .map(([key, value]) => `    ${key}: ${value},`)
    .join("\n");
  return `export const listFirms = define({\n${body}\n    handler: async () => ({ count: 0 }),\n  });`;
}

/** Required by the runtime and not by the rule: none, since the rule checks `handler` too (`CAP-05`, `CAP-10`). */
const LEFT_TO_THE_RUNTIME: readonly string[] = [];

const reported = (code: string, messageId: string): Linter.LintMessage[] =>
  lint(code).filter((message) => message.ruleId === RULE && message.messageId === messageId);

/** Values a typo or a new member could take: every runtime member and near misses of each. */
const candidates = (members: readonly string[], misses: readonly string[]): string[] => [
  ...members,
  ...members.map((member) => member.toUpperCase()),
  ...misses,
];

describe("capability-descriptor-complete's facts are the runtime's", () => {
  it("accepts every rung of the data class ladder and refuses anything else (CAP-16)", () => {
    for (const value of candidates(DATA_CLASS_ORDER, ["secret", "private", "sensitive", ""])) {
      const onLadder = (DATA_CLASS_ORDER as readonly string[]).includes(value);
      expect(reported(literal({ data_class: JSON.stringify(value) }), "dataClassOffLadder"), value).toHaveLength(onLadder ? 0 : 1);
    }
    const [message] = reported(literal({ data_class: '"secret"' }), "dataClassOffLadder");
    expect(message?.message).toContain(`(${DATA_CLASS_ORDER.join(", ")})`);
  });

  it("accepts every confirmation and refuses anything else (CAP-15)", () => {
    for (const value of candidates(CONFIRMATIONS, ["user", "agent", "both", "session", ""])) {
      const known = (CONFIRMATIONS as readonly string[]).includes(value);
      expect(reported(literal({ confirmed_by: JSON.stringify(value) }), "confirmationOffSet"), value).toHaveLength(known ? 0 : 1);
    }
    const [message] = reported(literal({ confirmed_by: '"user"' }), "confirmationOffSet");
    expect(message?.message).toContain(`not one of ${CONFIRMATIONS.join(", ")}`);
  });

  it("keeps off mcp exactly the side effects that decide a surface (MCP-15, CAP-15)", () => {
    // The runtime's surface facts that are side effects are the ones that withhold `mcp`.
    const modelEffects = SIDE_EFFECTS.filter((effect) => (SURFACE_FACTS as readonly string[]).includes(effect));
    expect(modelEffects.length).toBeGreaterThan(0);
    for (const effect of SIDE_EFFECTS) {
      const withholds = modelEffects.includes(effect);
      const effects = JSON.stringify(effect === "read" ? ["read"] : ["read", effect]);
      expect(reported(literal({ side_effects: effects, confirmed_by: '"host"' }), "hostConfirmedModelWork"), effect).toHaveLength(withholds ? 1 : 0);
      expect(reported(literal({ side_effects: effects, surfaces: '["mcp"]' }), "mcpAgainstFact"), effect).toHaveLength(withholds ? 1 : 0);
    }
  });

  it("requires exactly the fields the runtime refuses a descriptor without (CAP-05)", () => {
    const complete: Record<string, unknown> = {
      name: "list_firms",
      title: "List firms",
      summary: "List the firms.",
      required_scope: "crm:read",
      side_effects: ["read"],
      data_class: "internal",
      resource_type: "crm.firm",
      input: z.strictObject({}),
      output: z.object({ count: z.number() }),
      handler: async () => ({ count: 0 }),
    };
    expect(() => assertDescriptorComplete(complete as unknown as Capability)).not.toThrow();
    const required = new Set<string>();
    for (const field of Object.keys(complete)) {
      const { [field]: _omitted, ...rest } = complete;
      try {
        assertDescriptorComplete(rest as unknown as Capability);
      } catch {
        required.add(field);
      }
    }
    const missing = reported("export const listFirms = define({});", "missingField");
    const lintRequired = missing.map((message) => /missing '(\w+)'/.exec(message.message)?.[1]);
    expect(new Set([...lintRequired, ...LEFT_TO_THE_RUNTIME])).toEqual(required);
    // A field the rule comes to check leaves this list.
    expect(lintRequired.filter((field) => LEFT_TO_THE_RUNTIME.includes(field ?? ""))).toEqual([]);
  });
});
