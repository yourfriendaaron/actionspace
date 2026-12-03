/**
 * The generated enforcement table carries every rule of the plugin with the
 * IDs its `meta.docs.enforces` names, and every ID is a defined rule.
 */

import tsParser from "@typescript-eslint/parser";
import { Linter } from "eslint";
import { describe, expect, it } from "vitest";
import { expectCites, isRuleId, rootFileExists, tableRows } from "../corpus.js";
import { cite } from "../../src/cite.js";
import { renderEnforcementTable } from "../../src/enforcement-table.js";
import plugin, { EXPORT_TYPES_RULE, PLUGIN_NAMESPACE, reactHooksConfig, rules } from "../../src/eslint/index.js";

describe("the lint rule catalog", () => {
  const rows = tableRows(renderEnforcementTable(rules), "Lint rules");
  const implemented = Object.keys(rules);

  it("lists every rule of the plugin, and nothing else", () => {
    expect(implemented.length).toBeGreaterThan(15);
    expect([...rows.keys()]).toEqual(implemented);
  });

  it("gives each row the rule's own enforces", () => {
    for (const [name, rule] of Object.entries(rules)) {
      expect(rule.meta.docs?.enforces.length, name).toBeGreaterThan(0);
      expect(rows.get(name), name).toEqual(rule.meta.docs?.enforces);
    }
  });

  it("enforces only defined rules", () => {
    // `cite` throws on an unknown ID; a non-ID citation names a root file.
    for (const [name, rule] of Object.entries(rules)) {
      for (const token of rule.meta.docs?.enforces ?? []) {
        if (isRuleId(token)) expect(() => cite(token), `${name}: ${token}`).not.toThrow();
        else expect(rootFileExists(token), token).toBe(true);
      }
    }
  });

  it("gives every rule a description", () => {
    for (const [name, rule] of Object.entries(rules)) {
      expect(rule.meta.docs?.description, `${name} description`).toBeTruthy();
    }
  });

  it("carries a cite in every message, and each cite names a file that defines the rule", () => {
    for (const [name, rule] of Object.entries(rules)) {
      for (const [id, text] of Object.entries(rule.meta.messages)) {
        // `{{rule}}` is filled with `cite(...)` at report time; capabilities.test.ts holds that.
        if (text.includes("{{rule}}")) continue;
        // STACK.md has no rule IDs and ships outside the contracts package; its rule cites it by name.
        if (rule.meta.docs?.enforces?.includes("STACK.md")) expect(text, `${name}/${id}`).toContain("STACK.md");
        else expectCites(text, `${name}/${id}`);
      }
    }
  });

  it("turns every rule on at error in the recommended config", () => {
    const recommended = plugin.configs["recommended"] as { rules: Record<string, string> };
    for (const name of implemented) {
      expect(recommended.rules[`${PLUGIN_NAMESPACE}/${name}`], name).toBe("error");
    }
    expect(Object.keys(recommended.rules)).toHaveLength(implemented.length);
  });

  it("reports an untyped export through the export-types config, on TypeScript source only", () => {
    const config = [
      { files: ["**/*.ts"], languageOptions: { parser: tsParser } },
      plugin.configs["exportTypes"] as Linter.Config,
    ];
    const code = "export function f(a: number) { return a; }\n";
    const lint = (file: string) => new Linter({ configType: "flat" }).verify(code, config, file);
    expect(lint("src/a.ts").map((m) => [m.ruleId, m.severity])).toEqual([[EXPORT_TYPES_RULE, 2]]);
    expect(lint("test/a.ts")).toEqual([]);
  });

  it("holds browser code to React's hook rules at error through the react-hooks config (DSN-19)", () => {
    const config = [
      { files: ["**/*.tsx"], languageOptions: { parser: tsParser, parserOptions: { ecmaFeatures: { jsx: true } } } },
      plugin.configs["reactHooks"] as Linter.Config,
    ];
    const hooks = plugin.configs["reactHooks"] as { rules: Record<string, string> };
    expect(hooks.rules["react-hooks/exhaustive-deps"]).toBe("error");
    expect(new Set(Object.values(hooks.rules))).toEqual(new Set(["error"]));
    const code = "export function Field({ id }: { id: string }) { const label = useMemo(() => `field ${id}`, []); if (id) useState(0); return label; }\n";
    const lint = (file: string) => new Linter({ configType: "flat" }).verify(code, config, file).map((m) => [m.ruleId, m.severity]);
    expect(lint("apps/crm/ui/field.tsx")).toEqual(expect.arrayContaining([["react-hooks/exhaustive-deps", 2], ["react-hooks/rules-of-hooks", 2]]));
    expect(lint("packages/design-system/src/field.tsx").length).toBeGreaterThan(0);
    expect(lint("apps/crm/src/capabilities/field.tsx")).toEqual([]);
  });

  it("reads the ui layer from the layout setting the browser rules read", () => {
    const layout = { layers: { ui: "web" } };
    const config = [
      { files: ["**/*.tsx"], languageOptions: { parser: tsParser, parserOptions: { ecmaFeatures: { jsx: true } } } },
      reactHooksConfig(layout) as Linter.Config,
    ];
    const code = "export function Field({ id }: { id: string }) { if (id) useState(0); return id; }\n";
    const lint = (file: string) => new Linter({ configType: "flat" }).verify(code, config, file).map((m) => m.ruleId);
    expect(lint("apps/crm/web/field.tsx")).toEqual(["react-hooks/rules-of-hooks"]);
    expect(lint("apps/crm/ui/field.tsx")).toEqual([]);
    expect(lint("packages/design-system/src/field.tsx")).toEqual(["react-hooks/rules-of-hooks"]);
    expect(plugin.configs["reactHooks"]).toEqual(reactHooksConfig());
  });
});
