/**
 * `CAP-22`, `DSN-15`: a staged act's confirm refused `409 conflict` because
 * its record's version moved. When nothing the act depends on moved (another
 * writer touched a field the act neither reads nor writes, or only bumped the
 * version), the act is the same act at the record's new version: it is staged
 * again for the person to confirm, never silently confirmed. When a field it
 * depends on moved, the conflict stands and the person re-reads.
 */
import type { Concurrency } from "./descriptor.js";
import { canonicalize } from "./canonical.js";

export type RestageVerdict<I> =
  /** Only the version moved: the staged input at the record's current version, to stage again. */
  | { readonly kind: "restage"; readonly input: I }
  /** A field the act depends on moved: the conflict stands, naming the fields. */
  | { readonly kind: "conflict"; readonly moved: readonly string[] };

export interface RestageArgs<I extends Readonly<Record<string, unknown>>, R extends Readonly<Record<string, unknown>>> {
  /** The capability's `concurrency` declaration: its `expected_version` names the input field carrying the version. */
  readonly concurrency: Concurrency | undefined;
  /** The staged act's input, carrying the version it was staged at. */
  readonly input: I;
  /** The record as the act was staged against it. */
  readonly staged: R;
  /** The record as it reads now. */
  readonly current: R;
  /** The record's version token: `updated_at` or a counter (`DATA-08`). */
  readonly version: (record: R) => string | number;
  /** The record fields the act depends on; default every field except those that carry the version. */
  readonly fields?: readonly (keyof R & string)[];
  /** Fields that move with every write and say nothing of the act: the version's own, `updated_at`. A version counter under another column name must be listed in `ignored`. Default `["updated_at", "version"]`. */
  readonly ignored?: readonly (keyof R & string)[];
}

/** Whether a version-only move lets a staged act be staged again at the record's current version (`CAP-22`). */
export function restageOnVersionMove<I extends Readonly<Record<string, unknown>>, R extends Readonly<Record<string, unknown>>>(
  args: RestageArgs<I, R>,
): RestageVerdict<I> {
  const concurrency = args.concurrency;
  if (concurrency === undefined || !("expected_version" in concurrency)) {
    throw new Error("restageOnVersionMove: the capability declares no expected_version, so a confirm has no version to move (CAP-22).");
  }
  const field = concurrency.expected_version;
  if (!(field in args.input)) throw new Error(`restageOnVersionMove: the staged input carries no "${field}" (CAP-22).`);
  const ignored = new Set<string>(args.ignored ?? ["updated_at", "version"]);
  const keys = args.fields ?? [...new Set([...Object.keys(args.staged), ...Object.keys(args.current)])].filter((key) => !ignored.has(key));
  const moved = keys.filter((key) => canonicalize(args.staged[key] ?? null) !== canonicalize(args.current[key] ?? null)).sort();
  if (moved.length > 0) return { kind: "conflict", moved };
  return { kind: "restage", input: { ...args.input, [field]: args.version(args.current) } };
}
