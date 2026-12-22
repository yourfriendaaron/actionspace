/** The delta kinds `./reach.ts` names and its finding, apart from it so the marker schema reads them without the classifier. */

import { cite } from "../cite.js";

/** Every kind, with the contract rule printed beside each finding. */
export const REACH_KINDS = {
  scope_dropped:
    `${cite("CAP-07")}: no scope gates this capability any more, so every caller the app admits reaches it.`,
  agent_reach_added:
    `${cite("IDN-15d")}: the capability declared itself out of an agent's reach and no longer does.`,
  visibility_repointed:
    `${cite("CAP-19")}: the resource check reads another resource, id or form, so the principals it admits are not those it admitted.`,
  owner_list_added:
    `${cite("CAP-19")}: the owner check held one record to its owner and now stands aside for a list the handler filters.`,
  search_visibility_repointed:
    `${cite("CAP-20")}: search holds this resource type's cards to another resource, so who sees them has moved.`,
  search_data_class_lowered:
    `${cite("CAP-16")} and ${cite("CAP-20")}: the class of this resource type's search cards moved down the ladder.`,
  file_kind_moved_beside:
    `${cite("DATA-23")}: this field of the stored-file declaration moved in the change that loosened another, and the marker for that one does not cover it.`,
  union_widened:
    `${cite("CAP-06")}: the schema accepts input, or permits output, that its composition refused before.`,
} as const;

export type ReachKind = keyof typeof REACH_KINDS;

export interface RegistryReachFinding {
  capability: string;
  kind: ReachKind;
  /** The field, or the schema side and a pointer into it. */
  path: string;
  from: unknown;
  to: unknown;
  /** As `deltaDigest` gives it over the five fields above. */
  digest: string;
  message: string;
}

export function isReachKind(kind: string): kind is ReachKind {
  return Object.hasOwn(REACH_KINDS, kind);
}
