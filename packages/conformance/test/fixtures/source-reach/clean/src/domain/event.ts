import { wrapExternal } from "../../../kit.js";
import type { Busy } from "../connectors/calendar.js";

export interface EventLine {
  id: string;
  wrapped_subject: string;
}

export function presentLine(row: Record<string, string>): EventLine {
  return { id: row["id"] ?? "", wrapped_subject: wrapExternal("event_subject", row["subject"] ?? "") };
}

export function presentBody(row: Record<string, string>): { wrapped_body: string } {
  return { wrapped_body: wrapExternal("event_body", row["body"] ?? "") };
}

/** A connector type alone is no reach. */
export function freeHours(busy: readonly Busy[]): string[] {
  return busy.length === 0 ? ["09:00"] : ["11:00"];
}
