/**
 * The adopter's log-event catalog `templates/log-events.test.ts` imports as
 * `../src/log-events.js`, so the template typechecks against `mergeLogEvents`
 * and `LOG_LEVELS` from the capability pack (`tsconfig.test.json` merges this
 * directory with the repository root through `rootDirs`). Vitest collects no
 * file here.
 */
export const APP_EVENTS = {
  stub_event_recorded: { level: "info", fields: ["stub_id"] },
} as const;
