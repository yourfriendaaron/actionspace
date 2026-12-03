/**
 * scripts/semver-gate.mjs beyond the declarations: an edited migration or
 * migration template, a peer range that drops a major and a removed package
 * fail, a new migration, an edited role split and a raised peer floor pass,
 * and a publish.yml without its `major=` line cannot run. WF-18.
 */

import { afterAll, describe, expect, it } from "vitest";
import { GateRepo } from "./semver-gate-fixture.js";

const repo = new GateRepo("semver-gate-release-");
afterAll(() => repo.done());

describe("the gate on migrations, peers and packages", () => {
  it("migrations: edits fail, additions pass", () => {
    repo.branch("mig-edit");
    repo.write("packages/kernel/migrations/0001_init.sql", "CREATE TABLE t (id bigint);\n");
    repo.commit("mig-edit");
    const r = repo.gate();
    expect(r.rc, "an edited numbered migration fails").toBe(1);
    expect(r.out, "the failure names the migration").toContain("packages/kernel/migrations/0001_init.sql");

    repo.branch("tpl-edit");
    repo.write("packages/runtime-pg/migration-templates/x.sql", "CREATE TABLE __SCHEMA__.x (id bigint);\n");
    repo.commit("tpl-edit");
    expect(repo.gate().rc, "an edited migration template fails").toBe(1);

    repo.branch("mig-add");
    repo.write("packages/kernel/migrations/0002_more.sql", "CREATE TABLE u (id int);\n");
    repo.write("packages/kernel/migrations/role-split.sql", "GRANT SELECT ON t, u TO r;\n");
    repo.commit("mig-add");
    expect(repo.gate().rc, "a new migration and an edited role split pass").toBe(0);
  });

  it("peers and packages", () => {
    repo.branch("peer-floor");
    repo.edit("packages/p/package.json", (s) => s.replace('"t": "^5.9 || ^6.0", "z": "^4"', '"t": "^5.9.3 || ^6.0.3", "z": "^4.6.7"'));
    repo.commit("peer-floor");
    expect(repo.gate().rc, "a peer floor raised within its majors passes").toBe(0);

    repo.branch("peer-major");
    repo.edit("packages/p/package.json", (s) => s.replace('"t": "^5.9 || ^6.0"', '"t": "^6.0.3"'));
    repo.commit("peer-major");
    let r = repo.gate();
    expect(r.rc, "a peer range that drops a major fails").toBe(1);
    expect(r.out, "the failure names the package, the peer and the major").toContain("@fx/p: peer t ^5.9 || ^6.0 -> ^6.0.3 drops major 5");

    repo.branch("gone");
    repo.git("rm", "-rq", "packages/p");
    repo.commit("gone");
    r = repo.gate();
    expect(r.rc, "a package removed fails").toBe(1);
    expect(r.out, "the failure names the package").toContain("@fx/p: the package is gone");

    repo.branch("no-major");
    repo.edit(".github/workflows/publish.yml", (s) => s.replace("major=1", "version=1"));
    repo.commit("no-major");
    expect(repo.gate().rc, "a publish.yml without major= cannot run").toBe(2);
  });
});
