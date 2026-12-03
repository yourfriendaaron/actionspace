/**
 * TEMPLATE — a scheduled job's env parity with its app (`contracts/architecture.md`
 * `ARCH-22h`). Copy to `apps/<app>/test/job-parity.test.ts`, and write
 * `src/deploy-env.ts` to read the app's and each job's environment from the
 * deployment declarations the host is provisioned from: names, plain values and
 * secret references, never a secret's value.
 *
 * Fails when a declared job has no declared environment, or a job's
 * environment differs from its app's outside the job's allowlist: a missing or
 * extra name, a different plain value, or a different secret reference. The
 * same comparison is the deploy's job readback on the host
 * (`contracts/guides/environments.md` "Production verification").
 */

import { describe, expect, it } from "vitest";
import { envParity, schedulePlan } from "@yourfriendaaron/dev-stack";
// FILL IN: the module that reads the declared environments, and the app's declared jobs.
import { APP_ENV, JOB_ENVS, SCHEDULED_JOBS } from "../src/deploy-env.js";

describe("job env parity (ARCH-22h)", () => {
  const plan = schedulePlan(SCHEDULED_JOBS);

  it("declares an environment for every scheduled job", () => {
    expect(plan.filter((entry) => !Object.hasOwn(JOB_ENVS, entry.name)).map((entry) => entry.name)).toEqual([]);
  });

  it.each(plan.map((entry) => entry.name))("%s binds its app's environment outside its allowlist", (name) => {
    const declared = JOB_ENVS[name];
    if (declared === undefined) return;
    expect(envParity({ app: APP_ENV, job: declared.env, allowlist: declared.allowlist ?? {} })).toEqual([]);
  });
});
