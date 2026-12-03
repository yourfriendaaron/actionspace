/**
 * The adopter's deployment-environment module `templates/job-parity.test.ts`
 * imports as `../src/deploy-env.js`, so the template typechecks against the
 * dev-stack pack (`tsconfig.test.json` merges this directory with the
 * repository root through `rootDirs`). Vitest collects no file here.
 */
import type { EnvDeclaration, ScheduledJob } from "@yourfriendaaron/dev-stack";

export const APP_ENV: EnvDeclaration = {
  DATABASE_URL: { secret: "stub-database-url" },
  LOG_LEVEL: { value: "info" },
};

export const JOB_ENVS: Readonly<
  Record<string, { readonly env: EnvDeclaration; readonly allowlist?: Readonly<Record<string, string>> }>
> = {
  stub_drain: { env: APP_ENV },
};

export const SCHEDULED_JOBS: readonly ScheduledJob[] = [
  { name: "stub_drain", cadence: "*/5 * * * *", run: () => Promise.resolve() },
];
