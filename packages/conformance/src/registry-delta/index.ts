/**
 * The registry snapshot classifier: names every delta that makes a capability
 * more permissive (and the moves it sees but cannot rank, reported unranked),
 * and fails unless the change carries an approval marker for that exact delta.
 * `CAP-14`'s snapshot diff alone goes green once regenerated.
 *
 * Pure over four strings (two snapshots, two marker files).
 * `auditBaseRegistryDelta` (`../base-snapshot.ts`) reads them: the merge
 * base's snapshot and marker file, and the committed ones.
 *
 * The modules: `schema-walk.ts`, the one walk over two JSON Schemas, each
 * keyword move with its direction; `permissive.ts`, the loosening classifier;
 * `markers.ts`, the approval marker; `report.ts`, the gate holding each
 * loosening to its marker; `reach.ts`, the loosenings the classifier leaves
 * quiet and the check over them; `breaking.ts`, the breaking classifier and the
 * compatibility level it gates.
 *
 * Marker shape: `{ capability, kind, path, from, to, digest, approved_on, note }`.
 * - It binds to the delta (capability, kind, path, both values), so it cannot
 *   be recycled for a different change.
 * - Only markers this change introduces count; base markers are inert, so the
 *   file is an append-only ledger and a marker cannot precede its delta.
 * - An introduced marker that approves nothing fails the gate.
 * - The digest is an integrity check, not a lock: matching is on the values.
 *
 * ## Out of reach
 *
 * - Added or removed capabilities (a removal or rename breaks under `CAP-12`).
 * - Whether an annotation is true (`CAP-08`), or an approval sound (rung 4 of
 *   `contracts/guides/enforcement.md`).
 * - Fields `serialize()` omits; a test holds the field names read here against it.
 * - `compat_level`: `checkCompatibilityLevel` reads it (`API-15a`), because this
 *   classifier ranks what loosens a capability and the level ranks what breaks
 *   a caller.
 * - Unranked by this loosening classifier: `title`, `summary`, `rest` (the
 *   breaking classifier ranks a moved route under `API-15`), `audit_state`
 *   (`AUD-16`, bounded by `define()`). `audit_action` is reported unranked,
 *   since `define()` checks only its domain prefix (`CAP-09`).
 *   `watch` (`CAP-29`) is unranked too: every entry names a registered read
 *   capability's own `required_scope`, so the change read admits nobody who
 *   could not already read the type; a moved list is a contract diff reviewed
 *   by hand, not a widened grant.
 * - `derived_types` (`DATA-25`), present once a derived type is registered:
 *   the registry's derived types, which `checkDerivedSources` holds.
 * - `erases_derived` and `derived_erasure` (`DATA-20a`): additive, nullable
 *   facts of an erasure path's chain, which the registry computes, and a
 *   domain's derived erasure; a chain that differs from its erasures is what
 *   `checkErasurePaths` fails, an erasure lost from the snapshot what
 *   `checkDerivedSources` fails, on the snapshot alone.
 * - `agent_definitions` (`DATA-25`), present once one is registered: what
 *   binds the derived erasure and the transcript erasure, which
 *   `checkDerivedSources` and `checkTranscriptErasure` hold.
 * - A fact first declared: `inference`, `learning` or a `confirmed_by` where
 *   none stood only withholds surfaces (`CAP-15`), as does a `surfaces_reason`
 *   removed with the surface it excused.
 * - Composition inside a schema: `schema-walk.ts` reports a change to it
 *   unranked; this loosening classifier stays quiet on it, `reach.ts` names a
 *   union that admits more, and the breaking classifier ranks it as
 *   `validation_tightened`.
 * - A metric's `owner` (`CAP-06`): a label or owner change is not a change of
 *   meaning. A metric's `definition`, `unit` and `dimensions` moving at the
 *   same `version` is `metric_meaning_moved`, which no marker approves:
 *   raising the version is the fix. A version moved back is one too
 *   (`CAP-14`): the freed number can be reused by a later meaning. A change
 *   to the metric's SQL that moves what it counts is review's, since the
 *   snapshot carries no SQL. A row with no `metric` key on either side, an
 *   added or a removed metric owe this comparison nothing.
 */

export { BREAKING_KINDS, checkCompatibilityLevel, classifyBreakingDelta } from "./breaking.js";
export type { BreakingDelta, BreakingDeltaKind, CompatibilityInput, CompatibilityVerdict } from "./breaking.js";
export { ApprovalMarkerSchema, markerFor, markerMatches } from "./markers.js";
export type { ApprovalMarker } from "./markers.js";
export { DELTA_KINDS, classifyRegistryDelta, deltaDigest } from "./permissive.js";
export type { DeltaFinding, DeltaIdentity, DeltaKind } from "./permissive.js";
export { auditRegistryDeltaReach, classifyRegistryReach } from "./reach.js";
export type { RegistryReachVerdict } from "./reach.js";
export { REACH_KINDS } from "./reach-kinds.js";
export type { ReachKind, RegistryReachFinding } from "./reach-kinds.js";
export { auditRegistryDelta } from "./report.js";
export type { RegistryDeltaInput, RegistryDeltaVerdict } from "./report.js";
export { UNCOMPARED_KEYWORDS, diffSchemas, walkSchemas } from "./schema-walk.js";
export type { SchemaChange, SchemaChangeKind, SchemaMove, SchemaMoveDirection, SchemaStep } from "./schema-walk.js";
