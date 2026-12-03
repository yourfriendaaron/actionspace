import { wrapExternal } from "../../../kit.js";

export interface EventView {
  id: string;
  wrapped_subject: string;
  wrapped_body: string;
}

export function presentEvent(row: Record<string, string>): EventView {
  return {
    id: row["id"] ?? "",
    wrapped_subject: wrapExternal("event_subject", row["subject"] ?? ""),
    wrapped_body: wrapExternal("event_body", row["body"] ?? ""),
  };
}
