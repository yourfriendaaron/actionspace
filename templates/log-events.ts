/**
 * TEMPLATE — an app's own log events (`contracts/observability.md` `OBS-02`).
 * Copy to `apps/<app>/src/log-events.ts` and replace the examples. Names must
 * not reuse `PLATFORM_EVENTS` from `@yourfriendaaron/capability`
 * (`mergeLogEvents` refuses one that does).
 *
 * Each entry fixes the level (`OBS-04`) and lists every field its calls send
 * beyond `COMMON_LOG_FIELDS` (`OBS-09b`): a string in `fields`, a count,
 * duration, status or flag in `numbers`. A string field is an identifier or
 * fixed code, never an email, subject, body, prompt or model output; the
 * logger drops an unlisted string into `dropped_fields` (`OBS-09a`), and a
 * string sent under a `numbers` name too, and keeps an unlisted number or
 * boolean, but the catalog test reads a call's fields from its source and
 * holds every one to the entry, so a computed count is listed in `numbers`.
 * Only a value written as a number or boolean literal needs no listing.
 *
 * Wire it once, in `src/server.ts`:
 *
 *   const logger = createLogger({ app: "<app>", build: BUILD_STAMP, events: APP_EVENTS });
 *
 * and copy `templates/log-events.test.ts` to `apps/<app>/test/`.
 */

import type { LogEventCatalog } from "@yourfriendaaron/capability";

export const APP_EVENTS = {
  // A webhook whose signature did not verify: a refusal, expected rarely
  // (`guides/security.md` "Alerting" pages on it from a trusted sender).
  webhook_signature_invalid: { level: "warn", fields: ["provider"] },
  // Credential decryption failed: every call using it fails until a human acts.
  credential_decryption_failed: { level: "error", fields: ["provider"] },
  invoice_sync_reconciled: { level: "info", fields: ["provider"] },
  // An app with its own agent (`contracts/mcp.md` "The app's own agent"):
  // one line per model call of an agent turn, answered or not, and one for
  // the context assembly before its first call (`OBS-05j`). Counts are
  // `*_units`: the logger drops a key matching `token`.
  model_call_timed: {
    level: "info",
    fields: ["turn_id"],
    numbers: ["round", "duration_ms", "ttft_ms", "input_units", "output_units", "cache_read_input_units", "cache_creation_input_units"],
  },
  // With a context index (`MCP-30`): `index_outcome`, a fixed code, and the
  // number `index_rows`.
  agent_context_assembled: { level: "info", fields: ["turn_id", "index_outcome"], numbers: ["duration_ms", "index_rows"] },
  // A tool call naming a tool the turn was not offered (`MCP-26`); `tool`
  // only when the name has the tool-name shape.
  agent_tool_refused: { level: "warn", fields: ["turn_id", "reason", "tool"], numbers: ["round"] },
} as const satisfies LogEventCatalog;

export type AppEvent = keyof typeof APP_EVENTS;
