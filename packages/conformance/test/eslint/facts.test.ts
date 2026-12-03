/**
 * The rules that refuse a test restating a fact another file owns: a version
 * its manifest owns (`no-literal-manifest-facts`) and a set the kernel
 * package declares (`no-literal-registry-list`). Each invalid case is the
 * shape that turned a correct upgrade red; each valid one is its fix.
 */

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import noLiteralManifestFacts from "../../src/eslint/rules/no-literal-manifest-facts.js";
import noLiteralRegistryList from "../../src/eslint/rules/no-literal-registry-list.js";
import { tester } from "./tester.js";

const adopterTest = "/repo/apps/kernel/test/role-scopes.test.ts";
const packageTest = "/repo/packages/design-system/test/bundle.test.ts";
/** A real file inside this workspace's kernel package, whose nearest package.json names it. */
const kernelOwnTest = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "kernel", "test", "scopes.test.ts");

tester.run("no-literal-manifest-facts", noLiteralManifestFacts, {
  valid: [
    // The fix: the range derived from the pin beside it.
    { code: 'const pin = pkg.devDependencies["@tanstack/react-query"]; expect(pkg.peerDependencies["@tanstack/react-query"]).toBe(`^${pin}`);', filename: packageTest },
    { code: "expect(locked.get('.')?.get('typescript')).toBe(pin);", filename: packageTest },
    { code: "expect(lockfile).toContain(`'@typescript/typescript6>@typescript/old': npm:typescript@${pin}`);", filename: packageTest },
    // Not a manifest field, and not a version.
    { code: 'expect(result.status).toBe("1.2.3");', filename: packageTest },
    { code: 'expect(pkg.peerDependencies["react"]).toBe("workspace:^");', filename: packageTest },
    // A negated matcher states no fact.
    { code: 'expect(pkg.version).not.toBe("0.0.0");', filename: packageTest },
    // Source code is no test.
    { code: 'expect(pkg.peerDependencies.react).toBe("^19.0.0");', filename: "/repo/packages/design-system/src/check.ts" },
  ],
  invalid: [
    // A10: the peer range held to a literal the upgrade moves.
    { code: 'expect(pkg.peerDependencies["@tanstack/react-query"]).toBe("^5.105.3");', filename: packageTest, errors: [{ messageId: "manifestLiteral" }] },
    { code: 'const FLOOR = "^5.105.3"; expect(pkg.peerDependencies["@tanstack/react-query"]).toEqual(FLOOR);', filename: packageTest, errors: [{ messageId: "manifestLiteral" }] },
    { code: 'expect(manifest.devDependencies?.typescript).toBe("6.0.2");', filename: packageTest, errors: [{ messageId: "manifestLiteral" }] },
    { code: 'expect(root.packageManager).toBe("pnpm@10.12.1");', filename: packageTest, errors: [{ messageId: "manifestLiteral" }] },
    { code: 'expect(pkg.engines.node).toBe(">=22.12.0");', filename: adopterTest, errors: [{ messageId: "manifestLiteral" }] },
    { code: "expect(lockfile).toContain(\"'@typescript/typescript6>@typescript/old': npm:typescript@6.0.2\");", filename: packageTest, errors: [{ messageId: "lockfileLiteral" }] },
  ],
});

tester.run("no-literal-registry-list", noLiteralRegistryList, {
  valid: [
    // The fix: the set derived from the package's export, plus the adopter's own.
    { code: "expect(KERNEL_ADMIN_SCOPES).toEqual([...ADMIN_PAGE_SCOPES, ...OWN_SCOPES].sort());", filename: adopterTest },
    { code: "expect(admitted).toEqual(pairsOf(TOKENLESS_OPERATOR_ACTIONS));", filename: adopterTest },
    // The adopter's own entries: no kernel-owned entry in the list.
    { code: 'expect(registry.serialize().map((c) => c.name)).toEqual(["list_firms", "get_firm"]);', filename: adopterTest },
    { code: 'expect(ALL_SCOPES).toEqual(["crm:firm.read", "crm:firm.write"]);', filename: adopterTest },
    // One entry, a negated matcher, a count no set name carries.
    { code: 'expect(scopes).toEqual(["kernel:audit.read"]);', filename: adopterTest },
    { code: 'expect(scopes).not.toEqual(["kernel:audit.read", "kernel:freeze.write"]);', filename: adopterTest },
    { code: "expect(rows).toHaveLength(3);", filename: adopterTest },
    // The owning package's own tests hold its own sets.
    { code: 'expect(scopes).toEqual(["kernel:audit.read", "kernel:freeze.write"]);', filename: kernelOwnTest },
    // Source code is no test.
    { code: 'expect(scopes).toEqual(["kernel:audit.read", "kernel:freeze.write"]);', filename: "/repo/apps/kernel/src/check.ts" },
    // A count whose set word sits only in a callback or inside another word: a regex match count, the scenario's own spend.
    { code: "expect(history.match(/<\\/message>/g)).toHaveLength(2);", filename: adopterTest },
    { code: 'expect(spend.filter((entry) => entry.capability === "find_gaps")).toHaveLength(5);', filename: adopterTest },
    { code: 'expect((await operationRows()).filter((row) => row["capability"] === NAMES.cancel)).toHaveLength(5);', filename: adopterTest },
    { code: 'expect(GRANT.filter((scope) => scope.startsWith("crm:calendar."))).toHaveLength(3);', filename: adopterTest },
    // Kernel names only part of an entry the test composed: a scenario's audit action and result, a role and its audience.
    { code: 'expect(actions(page.rows)).toEqual(["kernel.refuse_sign_in:denied", "kernel.grant_role:success", "crm.list_firms:error"]);', filename: adopterTest },
    { code: 'expect(roles.map((role) => `${role.name} ${role.audience}`)).toEqual(["kernel.admin https://os.example.com", "crm.user https://crm.example.com"]);', filename: adopterTest },
    // A repeated entry: a sequence of events, not a set.
    { code: 'expect(actionsOf(result)).toEqual(["kernel.register_web_client", "kernel.create_service_principal", "kernel.register_web_client"]);', filename: adopterTest },
    // The scenario's own records.
    { code: 'expect(newAudits.map((row) => row.action)).toEqual(["kernel.revoke_service_principal", "kernel.register_web_client"]);', filename: adopterTest },
    { code: 'expect(rows.map((row) => row.action).reverse()).toEqual(["kernel.retire_agent_client", "kernel.register_web_client"]);', filename: adopterTest },
    // The subject was handed the kernel entries itself.
    { code: 'expect(resolveRoles([{ role_name: "crm.user" }, { role_name: "kernel.admin" }, { role_name: "crm.user" }])).toEqual(["crm.user", "kernel.admin"]);', filename: adopterTest },
  ],
  invalid: [
    // D3: a pinned ceiling that names the kernel's scopes.
    {
      code: 'const KERNEL_CEILING = ["kernel:audit.read", "kernel:signing_key.read", "crm:firm.read"]; expect(ceiling.sort()).toEqual(KERNEL_CEILING);',
      filename: adopterTest,
      errors: [{ messageId: "literalList" }],
    },
    // D3: the tokenless allowlist, as tuples.
    {
      code: 'const ALLOWED = [["operator:cold-start", "kernel.grant_role"], ["operator:audit-ops", "kernel.prune_audit_period"]] as const; expect(admitted).toStrictEqual(ALLOWED);',
      filename: adopterTest,
      errors: [{ messageId: "literalList" }],
    },
    // D3: the routes a kernel page answers.
    { code: 'expect(new Set(routes)).toEqual(new Set(["POST /admin/kill-switch/freeze", "GET /admin/audit"]));', filename: adopterTest, errors: [{ messageId: "literalList" }] },
    { code: 'expect(reads).toEqual(["kernel:audit.read", "kernel:freeze.read"].sort());', filename: "/repo/packages/scopes/test/scopes.test.ts", errors: [{ messageId: "literalList" }] },
    // D3: the count of a mirrored scope set.
    { code: "expect(ALL_SCOPES).toHaveLength(66);", filename: "/repo/packages/scopes/test/scopes.test.ts", errors: [{ messageId: "literalCount" }] },
    // The tables a package's migrations create, restated in order.
    {
      code: 'const TABLES = ["kernel.agent_ledger", "kernel.inbox_item"]; expect(ddl.filter((command) => command.tag === "CREATE TABLE").map((command) => command.identity)).toEqual(TABLES);',
      filename: adopterTest,
      errors: [{ messageId: "literalList" }],
    },
    // A count read through a set's name, with a callback beside it.
    { code: 'expect(registry.list().filter((c) => c.kind === "read")).toHaveLength(4);', filename: adopterTest, errors: [{ messageId: "literalCount" }] },
    { code: "expect(scopesOf(ceiling)).toHaveLength(12);", filename: adopterTest, errors: [{ messageId: "literalCount" }] },
    // A kernel entry beside one the subject was handed: the package supplied the rest.
    { code: 'expect(grantFor(["crm:firm.read"])).toEqual(["crm:firm.read", "kernel:audit.read"]);', filename: adopterTest, errors: [{ messageId: "literalList" }] },
    // An adopter names its own owned patterns.
    { code: 'expect(stories).toEqual(["ds-button--primary", "ds-button--ghost"]);', filename: adopterTest, options: [{ owned: ["^ds-"] }], errors: [{ messageId: "literalList" }] },
  ],
});
