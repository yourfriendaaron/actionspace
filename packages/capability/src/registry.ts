/**
 * The registry and `define()` (`CAP-01`, `CAP-04`, `CAP-05`, `CAP-14`). Checks
 * throw at module load, so an incomplete descriptor fails the boot, not a request.
 */

import { z } from "zod";
import type {
  Capability,
  Concurrency,
  Confirmation,
  DerivedSurface,
  RegisteredCapability,
  FailureState,
  Lifecycle,
  RateLimit,
  Reversal,
  SearchCapability,
  SearchDeclaration,
  SideEffect,
  SpendCap,
  Surface,
  SurfaceFact,
  OwnerVisibility,
  QualifiedResourceType,
  Visibility,
  WatchCapability,
  WatchDeclaration,
} from "./descriptor.js";
import {
  CONFIRMATIONS,
  DEFAULT_TYPING_AHEAD_RATE_LIMIT,
  LIFECYCLE_STATES,
  SIDE_EFFECTS,
  SURFACES,
  conceal,
  contradictedSurfaces,
  defaultAuditAction,
  defaultSurfaces,
  deriveSurfaces,
  domainOf,
  resolveDefaults,
  singleResourceVisibility,
  writes,
} from "./descriptor.js";
import { AUDIT_ACTION_PATTERN, AUDIT_INGEST_CAPS } from "./audit.js";
import { CONTINUATION_REASONS } from "./continuation.js";
import { DATA_CLASS_ORDER, atLeast, isDataClass, isSensitive } from "./data-class.js";
import type { DataClass } from "./data-class.js";
import { LINEAGE_REFUSAL_STATUS, STATUS_BY_CODE, isLineageRefusalCode } from "./errors.js";
import type { InvocationContext } from "./invocation-context.js";
import { readListFilters } from "./filters.js";
import { assertMetric, metricOf } from "./metric.js";
import { assertMoneyMovement, assertPayeeWriter } from "./money.js";
import { assertNotifies, notifiedKinds } from "./notification.js";
import { assertContactKinds, contactKindNames } from "./contact-kind.js";
import { FILE_INTAKE_FACTS, PRESIGNED_LINKS, assertFileKind, serializeFileKind } from "./file-kind.js";
import type { FileIntakeFact, PresignedLink, SerializedFileKind } from "./file-kind.js";
import type { KeyFilterDeclaration, LinkDeclaration } from "./filters.js";

/** `<verb>_<noun>`, snake_case, no app prefix (`CAP-12`). */
const NAME_PATTERN = /^[a-z][a-z0-9]*(_[a-z0-9]+)+$/;

/** An app-specific error code, `<app>.<code>` (`ERR-03`). */
const APP_CODE_PATTERN = /^[a-z][a-z0-9-]*\.[a-z][a-z0-9_]*$/;

/** The two side effects that can overwrite somebody else's change (`CAP-22`). */
const WRITING_EFFECTS: readonly SideEffect[] = ["write", "destructive"];

/** `<domain>.<resource>` (`CAP-27`): what `QualifiedResourceType` cannot check. */
const RESOURCE_TYPE_PATTERN = /^[a-z][a-z0-9-]*\.[a-z][a-z0-9_]*$/;

function zodDef(node: object): Record<string, unknown> | undefined {
  const internals = (node as { _zod?: { def?: unknown } })._zod;
  const def = internals?.def;
  return typeof def === "object" && def !== null ? (def as Record<string, unknown>) : undefined;
}

/** What a walk carries: the schemas it is inside, and the subtrees found clean. */
interface Walk {
  /** Ends a recursive schema. */
  within: WeakSet<object>;
  /** A schema reused at many paths is walked once, unless `held` moved under it. */
  clean: WeakSet<object>;
  /** Counts the verdicts that hold at one path only, so their subtree is read again elsewhere. */
  held: number;
}

const newWalk = (): Walk => ({ within: new WeakSet(), clean: new WeakSet(), held: 0 });

/**
 * The path of the first schema `found` names, with what it named. A
 * `z.lazy()` is read through to the schema it returns.
 */
function firstSchema(
  node: unknown,
  path: string,
  walk: Walk,
  found: (def: Record<string, unknown>, path: string, node: object) => string | undefined,
): { at: string; what: string } | undefined {
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = firstSchema(item, path, walk, found);
      if (hit !== undefined) return hit;
    }
    return undefined;
  }
  if (typeof node !== "object" || node === null) return undefined;
  if (walk.within.has(node) || walk.clean.has(node)) return undefined;
  walk.within.add(node);
  const held = walk.held;
  try {
    const def = zodDef(node);
    if (def === undefined) {
      // An object's `shape`.
      for (const [key, value] of Object.entries(node)) {
        const hit = firstSchema(value, path === "" ? key : `${path}.${key}`, walk, found);
        if (hit !== undefined) return hit;
      }
    } else {
      const what = found(def, path, node);
      if (what !== undefined) return { at: path === "" ? "the top level" : path, what };
      for (const [key, value] of Object.entries(def)) {
        if (key === "catchall" || key === "checks") continue;
        const hit = firstSchema(value, path, walk, found);
        if (hit !== undefined) return hit;
      }
      if (def["type"] === "lazy") {
        const hit = firstSchema((node as { _zod: { innerType?: unknown } })._zod.innerType, path, walk, found);
        if (hit !== undefined) return hit;
      }
    }
    if (walk.held === held) walk.clean.add(node);
    return undefined;
  } finally {
    walk.within.delete(node);
  }
}

/** `CAP-06`. */
function openObject(def: Record<string, unknown>): string | undefined {
  if (def["type"] !== "object") return undefined;
  const catchall = def["catchall"];
  const closed =
    typeof catchall === "object" &&
    catchall !== null &&
    zodDef(catchall)?.["type"] === "never";
  return closed ? undefined : "an object";
}

/** String formats whose pattern in Zod admits one length or a capped one. */
const BOUNDED_FORMATS: readonly unknown[] = [
  "uuid", "guid", "nanoid", "ulid", "xid", "ksuid",
  "date", "ipv4", "ipv6", "cidrv4", "cidrv6", "e164",
];

/** The checks that cap a string's or an array's length, and a set's or an upload's size. */
const LENGTH_CAPS: readonly unknown[] = ["max_length", "length_equals"];
const SIZE_CAPS: readonly unknown[] = ["max_size", "size_equals"];

/** The wrappers `batch_path` reads through to reach its array. */
const TRANSPARENT: readonly unknown[] = ["optional", "nullable", "default", "prefault", "nonoptional", "readonly", "catch"];

/** The array schemas `path` names in `input` (`CAP-25`): one per union option, all or none. */
function arrayAtPath(input: unknown, path: string | undefined): ReadonlySet<object> | undefined {
  const unwrap = (schema: unknown): { node: object; def: Record<string, unknown> } | undefined => {
    let node = schema;
    for (;;) {
      if (typeof node !== "object" || node === null) return undefined;
      const def = zodDef(node);
      if (def === undefined) return undefined;
      if (!TRANSPARENT.includes(def["type"])) return { node, def };
      node = def["innerType"];
    }
  };
  const under = (schema: unknown, segments: readonly string[]): object[] | undefined => {
    const at = unwrap(schema);
    if (at === undefined) return undefined;
    // A union of objects names the array where every option does, and refuses where any one
    // does not. A union at the array itself names none: `assertBatch` reads one array there.
    if (at.def["type"] === "union" && segments.length > 0) {
      const options = at.def["options"];
      if (!Array.isArray(options) || options.length === 0) return undefined;
      const branches = options.map((option) => under(option, segments));
      if (branches.some((branch) => branch === undefined)) return undefined;
      return (branches as object[][]).flat();
    }
    const [segment, ...rest] = segments;
    if (segment === undefined) return at.def["type"] === "array" ? [at.node] : undefined;
    const shape = at.def["type"] === "object" ? at.def["shape"] : undefined;
    if (typeof shape !== "object" || shape === null || !Object.hasOwn(shape, segment)) return undefined;
    return under((shape as Record<string, unknown>)[segment], rest);
  };
  if (path === undefined) return undefined;
  const found = under(input, path.split("."));
  return found === undefined || found.length === 0 ? undefined : new Set(found);
}

/**
 * `SEC-23`: a string, array, set or upload with no upper bound, a map, and a
 * value no schema constrains. `max_batch` is the bound of each array `batch`
 * names at `batchPath` (`CAP-25`), and of nothing inside it. Not read: the
 * output schema, how many entries a `z.record()` takes, and whether an upload
 * is validated by its content.
 */
function unbounded(
  def: Record<string, unknown>,
  path: string,
  node: object,
  walk: Walk,
  batch: ReadonlySet<object> | undefined,
  batchPath: string | undefined,
): string | undefined {
  const checks = (Array.isArray(def["checks"]) ? def["checks"] : []).map((check: unknown) =>
    typeof check === "object" && check !== null ? (zodDef(check) ?? {}) : {},
  );
  const capped = (caps: readonly unknown[]): boolean => checks.some((check) => caps.includes(check["check"]));
  switch (def["type"]) {
    case "string":
      return capped(LENGTH_CAPS) || [def, ...checks].some((check) => BOUNDED_FORMATS.includes(check["format"]))
        ? undefined
        : "a string";
    case "array":
      if (capped(LENGTH_CAPS)) return undefined;
      if (batch === undefined || !batch.has(node) || path !== batchPath) return "an array";
      walk.held += 1;
      return undefined;
    case "tuple":
      return def["rest"] === null || def["rest"] === undefined ? undefined : "an array";
    case "set":
      return capped(SIZE_CAPS) ? undefined : "a set";
    case "map":
      return "a map";
    case "file":
      return capped(SIZE_CAPS) ? undefined : "an upload";
    case "any":
    case "unknown":
    case "custom":
      return "an unconstrained value";
    default:
      return undefined;
  }
}

const NO_INPUT_FIELD = "names no field of the input schema";

/**
 * The input's JSON Schema at a dotted path: `{ schema }`, or `{ refused }`
 * saying why the path names no field. A union (`anyOf`, `oneOf`) defines a
 * field where every branch does, with one `type`; an intersection (`allOf`)
 * where any member does. A local `$ref` is followed, and with `intoArrays` an
 * array reads as its item.
 */
function inputSchemaAtPath(
  input: z.ZodType,
  path: string,
  options: { readonly intoArrays?: boolean } = {},
): { schema: Record<string, unknown> } | { refused: string } {
  const root = z.toJSONSchema(input, { io: "input" }) as Record<string, unknown>;
  const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;
  const deref = (
    node: Record<string, unknown>,
    seen: ReadonlySet<string>,
  ): { node: Record<string, unknown>; seen: ReadonlySet<string> } | undefined => {
    const ref = node["$ref"];
    if (typeof ref !== "string") return { node, seen };
    if (seen.has(ref) || !ref.startsWith("#/")) return undefined;
    let target: unknown = root;
    for (const part of ref.slice(2).split("/")) target = isObject(target) ? target[part.replace(/~1/g, "/").replace(/~0/g, "~")] : undefined;
    return isObject(target) ? deref(target, new Set([...seen, ref])) : undefined;
  };
  /** The type a nullable union carries: `[X, null]` is `X`, so nullability is no branch difference. */
  const typeOf = (schema: Record<string, unknown>): unknown => {
    const options = schema["anyOf"];
    if (Array.isArray(options) && options.length === 2) {
      const nulls = options.filter((option) => isObject(option) && option["type"] === "null");
      const other = options.find((option) => !(isObject(option) && option["type"] === "null"));
      if (nulls.length === 1 && isObject(other)) return other["type"] ?? null;
    }
    return schema["type"] ?? null;
  };
  type Step = { schema: Record<string, unknown> } | { refused: string } | undefined;
  const at = (raw: Record<string, unknown>, segments: readonly string[], seen: ReadonlySet<string>): Step => {
    const resolved = deref(raw, seen);
    if (resolved === undefined) return undefined;
    const node = resolved.node;
    // Every step carries the refs it followed, so an `allOf` cycle stops on revisit.
    const nextSeen = resolved.seen;
    const [segment, ...rest] = segments;
    if (segment === undefined) return { schema: node };
    const properties = node["properties"];
    if (isObject(properties) && isObject(properties[segment])) return at(properties[segment], rest, nextSeen);
    const union = [node["anyOf"], node["oneOf"]].find(Array.isArray) as unknown[] | undefined;
    if (union !== undefined && union.length > 0) {
      const branches = union.map((branch) => (isObject(branch) ? at(branch, segments, nextSeen) : undefined));
      const refused = branches.find((branch) => branch !== undefined && "refused" in branch);
      if (refused !== undefined) return refused;
      const found = branches.filter((branch): branch is { schema: Record<string, unknown> } => branch !== undefined);
      if (found.length === 0) return undefined;
      if (found.length < branches.length) {
        return { refused: `is defined by ${String(found.length)} of the ${String(branches.length)} branches of the input's union, and a call through another carries no id` };
      }
      const types = new Set(found.map((branch) => JSON.stringify(typeOf(branch.schema))));
      if (types.size > 1) return { refused: `has a different type in each branch of the input's union (${[...types].join(", ")})` };
      return found[0];
    }
    if (options.intoArrays === true && isObject(node["items"])) return at(node["items"], segments, nextSeen);
    const members = node["allOf"];
    if (Array.isArray(members)) {
      for (const member of members) {
        const found = isObject(member) ? at(member, segments, nextSeen) : undefined;
        if (found !== undefined) return found;
      }
    }
    return undefined;
  };
  return at(root, path.split("."), new Set()) ?? { refused: NO_INPUT_FIELD };
}

/** Never `localeCompare`, which moves with locale and ICU; conformance's `snapshot.ts` has a copy. */
function byCodePoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** `AUD-16`: readers' presence, fields sorted. */
function serializeAuditState(
  declaration: Capability["audit_state"],
): SerializedCapability["audit_state"] {
  if (declaration === undefined) return null;
  return {
    fields: [...declaration.fields].sort(byCodePoint),
    before: declaration.before !== undefined,
    after: declaration.after !== undefined,
    addendum: declaration.addendum === undefined
      ? null
      : { reason: declaration.addendum.reason },
  };
}

/** Resource types sorted by name; the ranking legs stay in the order search fuses them. */
function serializeSearch(search: SearchDeclaration | undefined): SerializedCapability["search"] {
  if (search === undefined) return null;
  return {
    resource_types: [...search.resource_types]
      .sort((a, b) => byCodePoint(a.resource_type, b.resource_type))
      .map((type) => ({
        resource_type: type.resource_type,
        read_scope: type.read_scope,
        data_class: type.data_class,
        external_text: type.external_text ?? null,
        key_kinds: [...type.key_kinds].sort(byCodePoint),
        visibility: type.visibility === undefined ? null : { resource: type.visibility.resource },
      })),
    ranking_legs: search.ranking_legs.map((leg) => ({ name: leg.name, reasons: [...leg.reasons] })),
    typing_ahead: { rate_limit: { per_principal: (search.typing_ahead?.rate_limit ?? DEFAULT_TYPING_AHEAD_RATE_LIMIT).per_principal } },
  };
}

/** A metric's meaning as the snapshot carries it (`CAP-14`). */
export interface SerializedMetric {
  definition: string;
  owner: string;
  version: number;
  unit: string;
  /** The dimensions the input offers, in declared order. */
  dimensions: string[];
}

function serializeMetric(cap: { readonly input: z.ZodType; readonly output: z.ZodType }): { metric?: SerializedMetric } {
  const metric = metricOf(cap);
  if (metric === undefined) return {};
  return {
    metric: {
      definition: metric.definition,
      owner: metric.owner,
      version: metric.version,
      unit: metric.unit,
      dimensions: [...metric.dimensions],
    },
  };
}

/** `CAP-29`: the change read's types sorted by name, each with its read scope. */
function serializeWatch(watch: WatchDeclaration | undefined): SerializedCapability["watch"] {
  if (watch === undefined) return null;
  return {
    types: [...watch.types]
      .sort((a, b) => byCodePoint(a.resource_type, b.resource_type))
      .map((type) => ({ resource_type: type.resource_type, read_scope: type.read_scope })),
  };
}

/** `API-12`: each input field that filters on a key kind, or `null` where none does. */
function serializeKeyFilters(input: z.ZodType): SerializedCapability["key_filters"] {
  const { key_filters } = readListFilters(input);
  return key_filters.length === 0 ? null : key_filters.map((filter) => ({ ...filter }));
}

export interface SerializedCapability {
  /** The app's compatibility level, repeated on every row so the snapshot stays a list (`CAP-14`). */
  compat_level: number;
  name: string;
  title: string;
  summary: string;
  lifecycle: Lifecycle;
  replaced_by: string | null;
  /** `null` on the app's search and the change read, which `search` or `watch` gates (`CAP-07`, `CAP-29`). */
  required_scope: string | null;
  /** The app's search alone carries it (`CAP-20`). */
  search: {
    resource_types: {
      resource_type: string;
      read_scope: string;
      data_class: DataClass;
      external_text: string | null;
      key_kinds: string[];
      visibility: { resource: string } | null;
    }[];
    ranking_legs: { name: string; reasons: string[] }[];
    /** What a typing-ahead call is held to, in its own bucket (`CAP-17`). */
    typing_ahead: { rate_limit: { per_principal: string } };
  } | null;
  /** The change read alone carries it (`CAP-29`), types sorted by name. */
  watch: { types: { resource_type: string; read_scope: string }[] } | null;
  /** Each input field that filters on a key kind, sorted by field (`API-12`); `null` where none does. */
  key_filters: KeyFilterDeclaration[] | null;
  /** A link capability alone carries it: the input field that names what its records are related to. */
  link: LinkDeclaration | null;
  visibility: Visibility | null;
  side_effects: SideEffect[];
  surfaces: Surface[];
  confirmed_by: Confirmation | null;
  surfaces_reason: string | null;
  audit_action: string;
  audit: "none" | null;
  audit_state: {
    fields: string[];
    before: boolean;
    after: boolean;
    addendum: { reason: string } | null;
  } | null;
  data_class: DataClass;
  resource_type: string;
  /** `CAP-29`: present only where declared, the further types its write marks, sorted. */
  touches?: string[];
  resource_id_path: string | null;
  idempotency: "key" | null;
  rest: { method: string; path: string; success: number } | null;
  rate_limit: RateLimit;
  spend_cap: SpendCap | null;
  /** The kinds it stages, sorted (`NTF-02`); `null` where it stages none. */
  notifies: string[] | null;
  /** The contact message kinds it stages, sorted (`CNT-02`); `null` where it stages none. */
  contact_kinds: string[] | null;
  max_batch: number | null;
  batch_path: string | null;
  invokes_destructive: true | null;
  concurrency: Concurrency | null;
  failure_states: FailureState[];
  reversal: Reversal | null;
  /** The stored file it touches, scan stance included (`SEC-23`); `null` where it touches none. */
  file_kind: SerializedFileKind | null;
  presigned_link: PresignedLink | null;
  /** `SEC-29`, `MCP-33`: present only where the capability issues an upload ticket. */
  file_intake?: FileIntakeFact;
  /** `IDN-15`: present, and `false`, only where the descriptor declares it. */
  agent_reachable?: false;
  /** `CAP-34`: present only on a money capability, with whether it declares `confirmation` and `mandate_policy`. */
  money_movement?: SerializedMoneyMovement;
  /** `CAP-35`: present only where `respond` is declared, each provider's result schema. */
  effect_results?: Record<string, unknown>;
  /**
   * `CAP-14`, `CAP-06`: present on a metric alone: what its numbers mean, so a
   * change of definition text, unit or dimensions at the same version is seen.
   */
  metric?: SerializedMetric;
  /** `DATA-25`: present on a learning write alone: its derived type, and every type a source of it may be, sorted. */
  derived?: { resource_type: string; data_class: DataClass; source_types: string[] };
  /**
   * `DATA-20a`: on an erasure path, the derived erasures the pipeline chains
   * after its handler, in order, as the registry reads them
   * (`derivedErasuresOf`); `null` where none reaches its type.
   */
  erases_derived: string[] | null;
  /**
   * `DATA-20a`: on a domain's `erase_derived` alone: the types a record of its
   * derived types may be made from (and, where it removes transcript rows,
   * every type an agent definition's read set names), those types, sorted,
   * and whether it removes the app's transcript rows.
   */
  derived_erasure: { source_types: string[]; derived_types: string[]; transcripts: boolean } | null;
  /**
   * `DATA-25`, `DATA-20a`: on every row, once the registry holds an agent
   * definition: each one's name and its read set's resource types, sorted.
   * An app whose registry holds none writes no lineage on the agent act
   * surface, so no derived erasure is owed for its learning writes.
   */
  agent_definitions?: SerializedAgentDefinition[];
  /**
   * `DATA-25`, `DATA-20a`: on every row, once the registry holds a derived
   * type: each one, sorted, with its domain, class and the types a record of
   * it may be made from, so a type no learning write names, such as a
   * generated document's, is in the snapshot too. The list repeats on each
   * row, as `compat_level` does, so the snapshot stays a list of rows.
   */
  derived_types?: SerializedDerivedType[];
  input: unknown;
  output: unknown;
}

/**
 * `CAP-15`. `declared`: an explicit list offers or withholds the surface where
 * no fact decides against it. `surfaces_reason`: an explicit list offers `ui`
 * or `rest` under `confirmed_by: "host"`, for the descriptor's recorded reason.
 */
export type SurfaceMatrixFact = SurfaceFact | "declared" | "surfaces_reason";

export interface SurfaceMatrixCell {
  offered: boolean;
  fact: SurfaceMatrixFact;
}

/** One capability's row of the committed surface matrix (`CAP-15`, `MCP-15`). */
export type SurfaceMatrixRow = { capability: string } & Record<Surface, SurfaceMatrixCell>;

function filled(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

/** A real `YYYY-MM-DD` calendar date. Expiry is the gate's check, never a boot refusal. */
function calendarDate(value: unknown): boolean {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/** Every message names its rule ID. */
export function assertDescriptorComplete(cap: Capability): void {
  if (typeof cap !== "object" || cap === null) {
    throw new Error("<unnamed capability>: descriptor must be an object (CAP-05).");
  }
  const raw = cap as unknown as Record<string, unknown>;
  const fail = (msg: string): never => {
    const label = filled(raw["name"]) ? raw["name"] : "<unnamed capability>";
    throw new Error(`${label}: ${msg}`);
  };

  if (typeof raw["name"] !== "string" || !NAME_PATTERN.test(raw["name"])) {
    fail(
      `name must be <verb>_<noun> in snake_case with no app prefix (CAP-12). ` +
        `Got "${String(raw["name"])}".`,
    );
  }
  if (!filled(raw["title"])) fail("title is required (CAP-05).");
  if (!filled(raw["summary"])) fail("summary is required (CAP-05).");
  if (raw["search"] !== undefined && raw["watch"] !== undefined) {
    fail("a capability is the app's search or its change read, never both (CAP-07, CAP-29).");
  }
  if (raw["search"] !== undefined) {
    assertSearch(cap, fail);
  } else if (raw["watch"] !== undefined) {
    assertWatch(cap, fail);
  } else {
    if (!filled(raw["required_scope"])) fail("required_scope is a single scope string (AUTHZ-05, CAP-07).");
    if (!SCOPE_PATTERN.test(cap.required_scope)) {
      fail(
        `required_scope must be <app>:<resource>.<verb> or <app>:<verb> (JWT-12). ` +
          `Got "${cap.required_scope}".`,
      );
    }
  }
  if (!Array.isArray(raw["side_effects"]) || raw["side_effects"].length === 0) {
    fail("side_effects needs at least one entry (CAP-08).");
  }
  for (const effect of raw["side_effects"] as readonly unknown[]) {
    if (!(SIDE_EFFECTS as readonly unknown[]).includes(effect)) {
      fail(
        `side_effects names "${String(effect)}", which is not one of ${JSON.stringify(SIDE_EFFECTS)} (CAP-08).`,
      );
    }
  }
  // `CAP-08`, `MCP-03`: a call out is a read or a write. Declared alone, it is
  // served to a host as read-only.
  if (
    cap.side_effects.includes("external") &&
    !cap.side_effects.includes("read") &&
    !cap.side_effects.includes("write")
  ) {
    fail(
      'side_effects "external" is owed beside "read" or "write": an external call reads or ' +
        'writes, and "external" alone is served as read-only (CAP-08, MCP-03).',
    );
  }
  if (cap.surfaces !== undefined) {
    if (!Array.isArray(cap.surfaces) || cap.surfaces.length === 0) {
      fail(
        "surfaces is empty, so nothing can invoke this. Omit the field for the " +
          "default set, or name the surfaces (CAP-15).",
      );
    }
    for (const surface of cap.surfaces) {
      if (!(SURFACES as readonly string[]).includes(surface)) {
        fail(`surfaces names "${String(surface)}", which is not one of ${JSON.stringify(SURFACES)} (CAP-15).`);
      }
    }
    if (cap.surfaces.includes("rest") && cap.rest === undefined) {
      fail('surfaces includes "rest" but no rest binding is declared (CAP-13).');
    }
  }
  if ((cap.surfaces ?? defaultSurfaces(cap)).includes("ui") && cap.rest === undefined) {
    fail(
      'this is offered on "ui" with no rest binding: the UI adapter serves a capability ' +
        "at its rest binding, offered on rest or not (CAP-13).",
    );
  }
  if (cap.rest !== undefined) assertRestBinding(cap, fail);
  if (!isDataClass(cap.data_class)) {
    fail(`data_class "${String(cap.data_class)}" is not on the data_class ladder (CAP-16).`);
  }
  if (!filled(raw["resource_type"])) {
    fail("resource_type is required: AUD-06 makes resource.type mandatory.");
  }
  if (!RESOURCE_TYPE_PATTERN.test(cap.resource_type)) {
    fail(
      `resource_type must be <domain>.<resource>, one member of the domain's ` +
        `resource-type enum (CAP-27). Got "${cap.resource_type}".`,
    );
  }
  if (cap.resource_type.length > AUDIT_INGEST_CAPS.resource_type) {
    fail(
      `resource_type "${cap.resource_type}" is over the audit log's ` +
        `${AUDIT_INGEST_CAPS.resource_type}-character cap (AUD-06).`,
    );
  }
  if (raw["touches"] !== undefined) assertTouches(cap, fail);
  if (cap.audit_action !== undefined) {
    if (typeof raw["audit_action"] !== "string" || !AUDIT_ACTION_PATTERN.test(raw["audit_action"])) {
      fail(
        `audit_action must be <domain>.<verb_noun> (CAP-09). Got "${String(raw["audit_action"])}". ` +
          `Omit it for the default, <domain>.<name>.`,
      );
    }
    const auditDomain = domainOf(cap.audit_action);
    const resourceDomain = domainOf(cap.resource_type);
    if (auditDomain !== resourceDomain) {
      fail(
        `audit_action "${cap.audit_action}" and resource_type "${cap.resource_type}" ` +
          `name different domains, "${auditDomain}" and "${resourceDomain}". One ` +
          `capability is in one domain: DATA-05 takes its connection handle from ` +
          `resource_type and AUD-06 files its audit row under audit_action (CAP-09, CAP-27).`,
      );
    }
  }
  const resolvedAuditAction =
    defaultAuditAction(cap);
  if (resolvedAuditAction.length > AUDIT_INGEST_CAPS.action) {
    fail(
      `the audit action "${resolvedAuditAction}" is over the audit log's ` +
        `${AUDIT_INGEST_CAPS.action}-character cap (AUD-06).`,
    );
  }

  if (!(raw["input"] instanceof z.ZodType)) {
    fail("input is required and must be a Zod schema (CAP-06).");
  }
  if (!(raw["output"] instanceof z.ZodType)) {
    fail("output is required and must be a Zod schema (CAP-06).");
  }
  if (typeof raw["handler"] !== "function") fail("handler is required (CAP-05, CAP-10).");

  // The output stays open on purpose: it strips a column nobody declared.
  const open = firstSchema(cap.input, "", newWalk(), openObject);
  if (open !== undefined) {
    fail(
      `the input schema leaves an object open at ${open.at}: write ` +
        `z.strictObject() at every level (CAP-06). z.object() strips an unknown ` +
        `key and z.looseObject() keeps it, so API-12's rejection of a typo'd ` +
        `filter holds nowhere, and neither form projects additionalProperties: false.`,
    );
  }
  const [misdeclared] = readListFilters(cap.input).problems;
  if (misdeclared !== undefined) {
    fail(
      `${misdeclared}. keyFilter(), givenKey() and givenRecord() are top-level fields of a list ` +
        `capability's input, and a link capability is given one record or one shared key (API-12, CAP-14).`,
    );
  }
  // The input alone: a bound on the output would refuse what the app already holds.
  const sizes = newWalk();
  const batch = arrayAtPath(cap.input, cap.batch_path);
  const loose = firstSchema(cap.input, "", sizes, (def, path, node) =>
    unbounded(def, path, node, sizes, batch, cap.batch_path),
  );
  if (loose !== undefined) {
    fail(
      `the input schema leaves ${loose.what} unbounded at ${loose.at}: give every ` +
        `string, array and set a .max() and every upload a size limit, and write no ` +
        `map, any, unknown or custom schema (SEC-23). A caller sets the size of what ` +
        `the handler reads, stores and audits.`,
    );
  }
  // Every surface projects the schemas as JSON Schema (the manifest,
  // `serialize()`, the MCP tools, the playbook's paging), so a schema Zod
  // cannot convert is refused here, attributed, not at the first projection
  // with no capability named. `z.date()` and `z.bigint()` are the usual ones.
  for (const [side, schema, io] of [
    ["input", cap.input, "input"],
    ["output", cap.output, "output"],
  ] as const) {
    try {
      // By reference, so a schema reused at every level converts once per node, not once per path.
      z.toJSONSchema(schema, { io, reused: "ref" });
    } catch {
      fail(
        `the ${side} schema must convert to JSON Schema: a type Zod cannot ` +
          `project, such as z.date() or z.bigint(), reaches no surface (CAP-06, MCP-08).`,
      );
    }
  }

  assertMetric(cap, fail);

  const mutating = writes(cap);
  if (cap.audit === "none" && isSensitive(cap.data_class)) {
    fail(`data_class "${cap.data_class}" cannot set audit "none" (AUD-04, CAP-09).`);
  }
  if (cap.audit === "none" && mutating) {
    fail(
      `side_effects ${JSON.stringify(cap.side_effects.filter((e) => WRITING_EFFECTS.includes(e)))} ` +
        `cannot set audit "none": the opt-out is for high-frequency reads (AUD-03, AUD-05, CAP-09).`,
    );
  }

  if (cap.audit_state !== undefined) assertAuditState(cap, fail);

  assertNotifies(cap, fail);
  assertContactKinds(cap, fail);

  if (cap.rate_limit !== undefined) {
    const limit: unknown = cap.rate_limit;
    if (typeof limit !== "object" || limit === null) {
      fail("rate_limit is { per_principal } or { none, reason, reattest_by }. Omit it for the default (CAP-17).");
    }
    if ("none" in cap.rate_limit) {
      if (!filled(cap.rate_limit.reason)) {
        fail("a rate_limit opt-out carries its reason in the field, not in a comment beside it (CAP-17).");
      }
      if (!calendarDate(cap.rate_limit.reattest_by)) {
        fail('a rate_limit opt-out carries reattest_by, a "YYYY-MM-DD" date to re-read its reason by (CAP-17).');
      }
    } else if (!filled(cap.rate_limit.per_principal)) {
      fail('rate_limit.per_principal is a rate such as "30/minute" (CAP-17).');
    }
  }

  if (cap.visibility) {
    if ("none" in cap.visibility) {
      if (!filled(cap.visibility.reason)) {
        fail("a visibility opt-out needs a reason in the field (CAP-19).");
      }
      if (!calendarDate(cap.visibility.reattest_by)) {
        fail('a visibility opt-out carries reattest_by, a "YYYY-MM-DD" date to re-read its reason by (CAP-19).');
      }
    } else if ("owner" in cap.visibility) {
      assertOwnerVisibility(cap, cap.visibility, fail);
    } else {
      if (!filled(cap.visibility.resource)) {
        fail("visibility names the resource type it gates (AUTHZ-10).");
      }
      if (cap.visibility.relation.length === 0) {
        fail(
          "visibility needs at least one relation: a declaration naming none " +
            "makes the resource invisible to everyone (AUTHZ-10).",
        );
      }
      if ("id" in cap.visibility && !filled(cap.visibility.id)) {
        fail("the single-resource visibility form names the input field holding the id (CAP-19).");
      }
    }
  }

  if (cap.failure_states !== undefined) assertFailureStates(cap.failure_states, fail);

  if (cap.continuation !== undefined && !(CONTINUATION_REASONS as readonly unknown[]).includes(cap.continuation.reason)) {
    fail(`continuation.reason is one of ${CONTINUATION_REASONS.join(", ")} (API-10).`);
  }

  if (cap.side_effects.includes("destructive") && cap.reversal === undefined) {
    fail(
      'side_effects includes "destructive", so a reversal is required: name the ' +
        "capability that undoes it, or opt out with a reason in the field (CAP-21).",
    );
  }
  if (cap.reversal) {
    if ("none" in cap.reversal) {
      if (!filled(cap.reversal.reason)) {
        fail("a reversal opt-out carries its reason in the field (CAP-21).");
      }
    } else {
      if (!filled(cap.reversal.capability)) {
        fail("a reversal names the capability that undoes this one (CAP-21).");
      }
      if (cap.reversal.capability === cap.name) {
        fail("a capability cannot reverse itself (CAP-21).");
      }
    }
  }

  // `CAP-22`. `resolveDefaults` fills a create's opt-out.
  const updates =
    cap.side_effects.includes("destructive") ||
    (cap.side_effects.includes("write") && cap.resource_id_path !== undefined);
  if (updates && cap.concurrency === undefined) {
    fail(
      "this write names an existing resource, so it declares a concurrency stance: " +
        "name the input field carrying the expected version, or opt out with a " +
        "reason in the field (CAP-22).",
    );
  }
  if (cap.concurrency) {
    if ("none" in cap.concurrency) {
      if (!filled(cap.concurrency.reason)) {
        fail("a concurrency opt-out carries its reason in the field (CAP-22).");
      }
    } else if (!filled(cap.concurrency.expected_version)) {
      fail("concurrency names the input field carrying the version the caller last saw (CAP-22).");
    } else if (cap.input instanceof z.ZodType) {
      // No dispatch step reads the name, so one no caller can send claims a check that never runs.
      // A union may define it in some branches only: an upsert's create has no prior version.
      // A batch may carry it in each row, named bare or by its path.
      const { input, batch_path } = cap;
      const name = cap.concurrency.expected_version;
      const names = batch_path === undefined ? [name] : [name, `${batch_path}.${name}`];
      const missing = names.every((path) => {
        const version = inputSchemaAtPath(input, path, { intoArrays: true });
        return "refused" in version && version.refused === NO_INPUT_FIELD;
      });
      if (missing) {
        fail(`concurrency.expected_version "${cap.concurrency.expected_version}" ${NO_INPUT_FIELD}, so no caller can send the version they last saw (CAP-22).`);
      }
    }
  }

  if (cap.idempotency !== undefined && (cap.idempotency as unknown) !== "key") {
    fail(
      `idempotency is "key" or absent. Got ${JSON.stringify(cap.idempotency)}: omit ` +
        `the field where no key deduplicates (API-13, CAP-23).`,
    );
  }

  if (cap.lifecycle !== undefined && !LIFECYCLE_STATES.includes(cap.lifecycle)) {
    fail(
      `lifecycle "${String(cap.lifecycle)}" is not one of ${JSON.stringify(LIFECYCLE_STATES)} (CAP-24).`,
    );
  }
  if (cap.replaced_by !== undefined) {
    if (!filled(cap.replaced_by)) {
      fail("replaced_by names the capability that supersedes this one (CAP-24).");
    }
    if (cap.replaced_by === cap.name) {
      fail("replaced_by names this capability itself (CAP-24).");
    }
    if ((cap.lifecycle ?? "active") !== "deprecated") {
      fail(
        "replaced_by is declared on a deprecated capability. An active one naming " +
          "a successor gives one question two answers (CAP-24).",
      );
    }
  }

  assertBatch(cap, fail);

  if (cap.invokes_destructive !== undefined && (cap.invokes_destructive as unknown) !== true) {
    fail("invokes_destructive is true or absent (CAP-08).");
  }

  if (
    cap.data_class === "restricted" &&
    cap.side_effects.includes("destructive") &&
    cap.surfaces?.includes("mcp") === true &&
    cap.max_batch === undefined &&
    !(cap.reversal !== undefined && "capability" in cap.reversal)
  ) {
    fail(
      'a restricted destructive capability on the "mcp" surface declares its ' +
        "bound: a max_batch, or a reversal naming the capability that undoes it (CAP-25, CAP-15).",
    );
  }

  assertSurfaceFacts(cap, fail);
  assertFileFacts(cap, fail);
  assertMandatePolicy(cap, fail);
  assertRespond(cap, fail);
  assertSandboxRun(cap, fail);
  if (cap.money_movement !== undefined) assertMoneyMovement(cap, z.toJSONSchema(cap.input, { io: "input" }) as Record<string, unknown>, fail);
  assertPayeeWriter(cap, fail);

  // `CAP-26a`. A route that ends in a path parameter addresses one resource,
  // and a write or an external call under any parameter acts on one; a POST
  // that derives its id from the output creates one beneath a parent.
  const segments = (cap.rest?.path ?? "").split("/");
  const parameter = /^\{[A-Za-z0-9_]+\}$/;
  const acts = mutating || cap.side_effects.includes("external");
  const addressed = acts ? segments.some((segment) => parameter.test(segment)) : parameter.test(segments.at(-1) ?? "");
  const creates = cap.rest?.method === "POST" && cap.resource_id !== undefined;
  if (addressed && cap.resource_id_path === undefined && !creates) {
    fail(
      `rest.path "${cap.rest?.path}" addresses a resource by a path parameter and no resource_id_path names ` +
        `the input field holding its id, so its denial and error rows would carry no subject. Declare ` +
        `resource_id_path, or on a POST that creates beneath a parent, resource_id (CAP-26a).`,
    );
  }
  if (cap.resource_id_path !== undefined) {
    if (!filled(cap.resource_id_path)) {
      fail("resource_id_path names the input field the resource id sits in (CAP-26a).");
    }
    const single = singleResourceVisibility(cap);
    if (single !== undefined && single.id !== cap.resource_id_path) {
      fail(
        `resource_id_path "${cap.resource_id_path}" and visibility.id "${single.id}" ` +
          `name different input fields for one resource (CAP-26a).`,
      );
    }
    const atPath = cap.input instanceof z.ZodType ? inputSchemaAtPath(cap.input, cap.resource_id_path) : undefined;
    if (atPath !== undefined && "refused" in atPath) {
      fail(`resource_id_path "${cap.resource_id_path}" ${atPath.refused} (CAP-26a).`);
    }
  }

  if (cap.spend_cap) {
    if (!cap.side_effects.includes("external")) {
      fail('a spend_cap means this calls a model, so side_effects must include "external" (CAP-18).');
    }
    if (cap.spend_cap.per_principal_per_day <= 0) {
      fail("spend_cap.per_principal_per_day must be positive (CAP-18).");
    }
    if (!filled(cap.spend_cap.currency)) fail("spend_cap.currency is required (CAP-18).");
  }
}

/** A column the owner form names: lowercase snake_case, as `DATA-21`'s stock policy interpolates it. */
const OWNER_COLUMN_PATTERN = /^[a-z_][a-z0-9_]{0,62}$/;

/**
 * `CAP-19`, `AUTHZ-10`. The owner form names its column and nothing of the
 * relation form; the single form returns the record the pipeline compares, so
 * its output carries the column.
 */
function assertOwnerVisibility(cap: Capability, visibility: OwnerVisibility, fail: (msg: string) => never): void {
  const raw = visibility as unknown as Record<string, unknown>;
  const extra = Object.keys(raw).filter((key) => key !== "owner" && key !== "list");
  if (extra.length > 0) {
    fail(`the owner visibility form takes owner and list only, not ${extra.join(", ")}; it governs resource_type (AUTHZ-10).`);
  }
  if (typeof raw["owner"] !== "string" || !OWNER_COLUMN_PATTERN.test(raw["owner"])) {
    fail("visibility.owner names the column holding the owner's sub, a lowercase snake_case identifier (CAP-19).");
  }
  if (raw["list"] !== undefined && raw["list"] !== true) {
    fail("the owner visibility form's list is true or absent (CAP-19).");
  }
  if (raw["list"] === true) return;
  const output: unknown = cap.output;
  if (!(output instanceof z.ZodObject) || !Object.hasOwn(output.shape, visibility.owner)) {
    fail(
      `the single owner visibility form compares the returned record's "${visibility.owner}" to the effective ` +
        "principal, so the output object carries that field (AUTHZ-10).",
    );
  }
}

/** The tag grammar `wrapExternal` takes (`SEC-08`). */
const EXTERNAL_TAG_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

/** A key kind, a ranking leg and a match reason: lowercase snake_case. */
const SEARCH_NAME_PATTERN = /^[a-z][a-z0-9_]*$/;

/** `CAP-20`. The declaration that stands where `required_scope` and `visibility` stand on any other capability. */
function assertSearch(cap: Capability, fail: (msg: string) => never): void {
  const raw = cap as unknown as Record<string, unknown>;
  const search = raw["search"] as SearchDeclaration | null;
  if (raw["required_scope"] !== undefined) {
    fail(
      "the app's search declares no required_scope: a caller holding any declared resource " +
        "type's read scope is admitted, and each entry by its own type's (CAP-20).",
    );
  }
  if (raw["visibility"] !== undefined) {
    fail("the app's search declares no visibility of its own: each resource type names its governing resource (CAP-20).");
  }
  if (typeof search !== "object" || search === null || !Array.isArray(search.resource_types) || search.resource_types.length === 0) {
    fail("search names at least one resource type (CAP-20).");
  }
  const declared = (search as SearchDeclaration).resource_types;
  const seen = new Set<string>();
  for (const type of declared) {
    const name = String((type as { resource_type?: unknown } | null)?.resource_type);
    if (typeof type !== "object" || type === null || !RESOURCE_TYPE_PATTERN.test(name)) {
      fail(`search resource type "${name}" must be <domain>.<resource> (CAP-27).`);
    }
    if (seen.has(name)) fail(`search declares the resource type "${name}" twice (CAP-20).`);
    seen.add(name);
    if (typeof type.read_scope !== "string" || !SCOPE_PATTERN.test(type.read_scope)) {
      fail(
        `the read scope of "${name}" must be <app>:<resource>.<verb> or <app>:<verb> (JWT-12). ` +
          `Got "${String(type.read_scope)}".`,
      );
    }
    if (!isDataClass(type.data_class)) {
      fail(`the data_class of "${name}", "${String(type.data_class)}", is not on the data_class ladder (CAP-16).`);
    }
    if (type.external_text !== undefined && !EXTERNAL_TAG_PATTERN.test(String(type.external_text))) {
      fail(`the external-text tag of "${name}" must be a simple identifier (SEC-08).`);
    }
    if (!Array.isArray(type.key_kinds) || !type.key_kinds.every((kind) => SEARCH_NAME_PATTERN.test(String(kind)))) {
      fail(`the key kinds of "${name}" are lowercase snake_case names.`);
    }
    if (type.visibility !== undefined && !filled((type.visibility as { resource?: unknown } | null)?.resource)) {
      fail(`the visibility of "${name}" names the governing resource type (AUTHZ-10).`);
    }
  }
  const legs = (search as SearchDeclaration).ranking_legs;
  if (!Array.isArray(legs) || legs.length === 0) fail("search names at least one ranking leg.");
  for (const leg of legs) {
    if (typeof leg !== "object" || leg === null || !SEARCH_NAME_PATTERN.test(String(leg.name))) {
      fail(`a ranking leg's name is lowercase snake_case. Got "${String((leg as { name?: unknown } | null)?.name)}".`);
    }
    if (!Array.isArray(leg.reasons) || leg.reasons.length === 0 || !leg.reasons.every((reason: unknown) => SEARCH_NAME_PATTERN.test(String(reason)))) {
      fail(`the ranking leg "${leg.name}" names its match reasons, each lowercase snake_case.`);
    }
  }
  const typing: unknown = (search as SearchDeclaration).typing_ahead;
  if (typing !== undefined && !filled((typing as { rate_limit?: { per_principal?: unknown } } | null)?.rate_limit?.per_principal)) {
    fail('search.typing_ahead.rate_limit.per_principal is a rate such as "600/minute" (CAP-17).');
  }
  const highest = declared.reduce<DataClass>(
    (top, type) => (atLeast(type.data_class, top) ? type.data_class : top),
    DATA_CLASS_ORDER[0],
  );
  if (cap.data_class !== highest) {
    fail(
      `data_class "${String(cap.data_class)}" is not the highest class search may return, ` +
        `"${highest}" (CAP-16, CAP-20).`,
    );
  }
  if (Array.isArray(raw["side_effects"]) && raw["side_effects"].some((effect) => effect !== "read" && effect !== "external")) {
    fail('search reads, and is "external" only where an embedder is bound (CAP-08, CAP-20).');
  }
}

/**
 * `CAP-29`, `AUD-05`. The change read's declaration, standing where
 * `required_scope` and `visibility` stand on every other capability. It reads
 * marks and writes nothing, so it is a high-frequency read with audit "none".
 */
function assertWatch(cap: Capability, fail: (msg: string) => never): void {
  const raw = cap as unknown as Record<string, unknown>;
  if (raw["visibility"] !== undefined) {
    fail("the change read declares no visibility of its own: each watched type names a read capability's scope (CAP-29).");
  }
  if (raw["required_scope"] !== undefined) {
    fail(
      "the change read declares no required_scope: a caller holding any watched type's read " +
        "scope is admitted, and the answer names only the requested types it may read (CAP-29).",
    );
  }
  const watch = raw["watch"] as WatchDeclaration | null;
  if (typeof watch !== "object" || watch === null || !Array.isArray(watch.types) || watch.types.length === 0) {
    fail("watch names at least one resource type (CAP-29).");
  }
  const seen = new Set<string>();
  for (const type of watch.types) {
    const name = String((type as { resource_type?: unknown } | null)?.resource_type);
    if (typeof type !== "object" || type === null || !RESOURCE_TYPE_PATTERN.test(name)) {
      fail(`watched resource type "${name}" must be <domain>.<resource> (CAP-27).`);
    }
    if (seen.has(name)) fail(`watch declares the resource type "${name}" twice (CAP-29).`);
    seen.add(name);
    if (typeof type.read_scope !== "string" || !SCOPE_PATTERN.test(type.read_scope)) {
      fail(
        `the read scope watched for "${name}" must be <app>:<resource>.<verb> or <app>:<verb> (JWT-12). ` +
          `Got "${String(type.read_scope)}".`,
      );
    }
  }
  if (
    raw["side_effects"] !== undefined &&
    (!Array.isArray(raw["side_effects"]) || raw["side_effects"].length !== 1 || raw["side_effects"][0] !== "read")
  ) {
    fail('the change read declares side_effects ["read"] alone: it reads marks and writes nothing (CAP-08, CAP-29).');
  }
}

/**
 * `CAP-29`, `DATA-01`. The further types a write changes, each named as a
 * `resource_type` is and in the capability's own domain: a domain writes only
 * its own schema, and reaches another by invoking its capability, which marks
 * its own write.
 */
function assertTouches(cap: Capability, fail: (msg: string) => never): void {
  const touches = (cap as unknown as Record<string, unknown>)["touches"];
  if (!Array.isArray(touches)) fail("touches is a list of resource types (CAP-29).");
  if (touches.length === 0) fail("touches is empty: omit the field, and the write marks its resource_type alone (CAP-29).");
  if (!writes(cap)) {
    fail('touches is declared on a write alone: only a "write" or "destructive" capability leaves change marks (CAP-29).');
  }
  const domain = domainOf(cap.resource_type);
  const seen = new Set<string>();
  for (const type of touches as readonly unknown[]) {
    const name = String(type);
    if (typeof type !== "string" || !RESOURCE_TYPE_PATTERN.test(type)) {
      fail(`touches names "${name}", which is not <domain>.<resource> (CAP-27).`);
    }
    if (name.length > AUDIT_INGEST_CAPS.resource_type) {
      fail(`touches names "${name}", over the audit log's ${AUDIT_INGEST_CAPS.resource_type}-character cap for a resource type (AUD-06).`);
    }
    if (domainOf(name) !== domain) {
      fail(
        `touches names "${name}", outside its own domain "${domain}": a domain writes only its own schema, ` +
          "and the other domain's capability marks its own write (DATA-01, CAP-29).",
      );
    }
    if (name === cap.resource_type) fail(`touches names "${name}", its own resource_type, which is always marked (CAP-29).`);
    if (seen.has(name)) fail(`touches names "${name}" twice (CAP-29).`);
    seen.add(name);
  }
}

/**
 * `CAP-15`, `MCP-15`. The declared facts and the surfaces agree. `surfaces_reason`
 * excuses `ui` or `rest` under `confirmed_by: "host"` and nothing else.
 */
function assertSurfaceFacts(cap: Capability, fail: (msg: string) => never): void {
  const raw = cap as unknown as Record<string, unknown>;
  if (cap.confirmed_by !== undefined && !(CONFIRMATIONS as readonly unknown[]).includes(cap.confirmed_by)) {
    fail(
      `confirmed_by "${String(cap.confirmed_by)}" is not one of ${JSON.stringify(CONFIRMATIONS)} (CAP-15).`,
    );
  }
  if ("surfaces_reason" in raw && raw["surfaces_reason"] !== undefined && !filled(raw["surfaces_reason"])) {
    fail("surfaces_reason is a filled string saying why the list departs from the declared facts (CAP-15).");
  }
  if (cap.side_effects.includes("learning") && !writes(cap)) {
    fail(
      'side_effects "learning" stores text the app derived, so side_effects ' +
        'also declares "write" (CAP-08).',
    );
  }
  if (cap.confirmed_by === "host") {
    const modelFact = (["inference", "learning"] as const).find((e) => cap.side_effects.includes(e));
    if (modelFact !== undefined) {
      fail(
        `confirmed_by "host" places this on the "mcp" surface, and side_effects "${modelFact}" ` +
          "keeps it off: nothing on the host surface requires the app's inference or a " +
          "learning write (MCP-15, CAP-15).",
      );
    }
  }
  if (cap.surfaces === undefined) {
    if (cap.surfaces_reason !== undefined) {
      fail(
        "surfaces_reason is declared without a surfaces list, so it excuses nothing. " +
          'Declare it only beside a list that names "ui" or "rest" under confirmed_by "host" (CAP-15).',
      );
    }
    if (defaultSurfaces(cap).length === 0) {
      fail(
        'the declared facts leave no surface: confirmed_by "host" withholds every surface but ' +
          '"mcp", and an unbounded restricted destructive capability stays off "mcp". Declare ' +
          "a max_batch or a reversal naming the capability that undoes it (CAP-25, CAP-15).",
      );
    }
    return;
  }
  const mcp = deriveSurfaces(cap).mcp;
  if (cap.surfaces.includes("mcp") && !mcp.offered) {
    fail(
      `surfaces names "mcp", which ${describeFact(mcp.fact)} withholds. An action offered on ` +
        '"mcp" completes there under the host\'s model and approval, so no surfaces_reason ' +
        "excuses it: drop the surface (CAP-15, MCP-15).",
    );
  }
  const contradicted = contradictedSurfaces(cap, cap.surfaces);
  if (contradicted.length === 0) {
    if (cap.surfaces_reason !== undefined) {
      fail(
        'surfaces_reason is declared, and surfaces names neither "ui" nor "rest" under ' +
          'confirmed_by "host". A reason that excuses nothing goes stale: remove it (CAP-15).',
      );
    }
    return;
  }
  if (cap.surfaces_reason === undefined) {
    const named = contradicted.map((c) => `"${c.surface}" (withheld by ${describeFact(c.fact)})`).join(", ");
    fail(
      `surfaces names ${named}. Drop the surface, or record why in surfaces_reason (CAP-15, MCP-15).`,
    );
  }
}

/** `CAP-34`. A money capability's declaration as the snapshot carries it. */
export interface SerializedMoneyMovement {
  direction: string;
  rail: string;
  payable: { resource_type: string; id_path: string; amount_path: string; currency_path: string; counterparty_path: string };
  confirmation: boolean;
  mandate_policy: boolean;
}

function serializeMoneyMovement(c: RegisteredCapability): SerializedMoneyMovement {
  const m = c.money_movement!;
  const { resource_type, id_path, amount_path, currency_path, counterparty_path } = m.payable;
  return {
    direction: m.direction,
    rail: m.rail,
    payable: { resource_type, id_path, amount_path, currency_path, counterparty_path },
    confirmation: c.confirmation !== undefined,
    mandate_policy: c.mandate_policy !== undefined,
  };
}

/**
 * `CAP-31`. A capability reachable mandated declares the whole
 * `mandate_policy` (a bounds JSON Schema object, `evaluate` and `compare`)
 * and `idempotency: "key"`, so a retried act is one business operation; one
 * without both never runs mandated. A mandatable capability is a write a
 * cloud agent reaches, never one no agent reaches.
 */
function assertMandatePolicy(cap: Capability, fail: (msg: string) => never): void {
  const policy = (cap as unknown as Record<string, unknown>)["mandate_policy"];
  if (policy === undefined) return;
  const fields = typeof policy === "object" && policy !== null ? (policy as Record<string, unknown>) : undefined;
  const bounds = fields?.["bounds"];
  if (
    fields === undefined ||
    typeof bounds !== "object" ||
    bounds === null ||
    Array.isArray(bounds) ||
    typeof fields["evaluate"] !== "function" ||
    typeof fields["compare"] !== "function"
  ) {
    fail("mandate_policy declares a bounds JSON Schema object, an evaluate and a compare; without all three it never runs mandated (CAP-31).");
  }
  if (cap.idempotency !== "key") {
    fail('mandate_policy is declared without idempotency "key": a mandated act is one business operation across retries (CAP-31, CAP-31a).');
  }
  if (cap.agent_reachable === false) {
    fail("mandate_policy is declared on a capability no cloud agent reaches (agent_reachable: false), so no mandate covers it (CAP-31, IDN-15d).");
  }
}

/**
 * `CAP-35`. `respond` and `effect_results` come together: a function, and a
 * schema per provider whose result it reads. Only a write stages an effect
 * (`DATA-14`), so only a write declares them.
 */
function assertRespond(cap: Capability, fail: (msg: string) => never): void {
  const raw = cap as unknown as Record<string, unknown>;
  const respond = raw["respond"];
  const results = raw["effect_results"];
  if (respond === undefined && results === undefined) return;
  if (typeof respond !== "function" || typeof results !== "object" || results === null || Array.isArray(results)) {
    fail("respond and effect_results are declared together: a function, and a schema per provider whose result it reads (CAP-35).");
  }
  const providers = Object.keys(results);
  if (providers.length === 0) fail("effect_results names at least one provider (CAP-35).");
  for (const provider of providers) {
    if (!filled(provider) || !((results as Record<string, unknown>)[provider] instanceof z.ZodType)) {
      fail(`effect_results maps each provider name to a Zod schema; "${provider}" does not (CAP-35, DATA-14).`);
    }
  }
  if (!writes(cap)) fail("respond is declared on a capability that writes nothing, so it stages no effect (CAP-35, DATA-14).");
}

/** A hostname as `sandbox_run` names one: lower case, no scheme, port or path. */
const SANDBOX_EGRESS_HOST = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
/** A secret's name in the typed configuration accessor, never a value. */
const SANDBOX_SECRET_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

/**
 * `SEC-31a`. A capability running code in the agent sandbox bounds every run
 * at declaration: a whole positive CPU, memory and wall-clock ceiling, a cost
 * ceiling only in a currency, and each egress host named once, each secret
 * towards one host, so the adapter substitutes it nowhere else.
 */
function assertSandboxRun(cap: Capability, fail: (msg: string) => never): void {
  const declared = (cap as unknown as Record<string, unknown>)["sandbox_run"];
  if (declared === undefined) return;
  const run = typeof declared === "object" && declared !== null ? (declared as Record<string, unknown>) : undefined;
  const ceiling = run?.["ceiling"];
  const bounds = typeof ceiling === "object" && ceiling !== null ? (ceiling as Record<string, unknown>) : undefined;
  const positive = (value: unknown): boolean => Number.isSafeInteger(value) && (value as number) > 0;
  if (run === undefined || bounds === undefined || !positive(bounds["cpu_seconds"]) || !positive(bounds["memory_mib"]) || !positive(run["wall_clock_s"])) {
    fail("sandbox_run declares a ceiling of whole positive cpu_seconds and memory_mib and a whole positive wall_clock_s; an unbounded run is never declared (SEC-31a).");
  }
  const cost = bounds["cost_micro"];
  const currency = bounds["currency"];
  if (cost !== undefined && !(Number.isSafeInteger(cost) && (cost as number) >= 0)) {
    fail("sandbox_run's cost_micro is a whole non-negative number of micro-units (DATA-12).");
  }
  if ((cost === undefined) !== (currency === undefined) || (currency !== undefined && !(typeof currency === "string" && /^[A-Z]{3}$/.test(currency)))) {
    fail("sandbox_run's cost_micro and currency come together, the currency an ISO 4217 code (CAP-18b).");
  }
  const egress = run["egress"];
  if (!Array.isArray(egress)) fail("sandbox_run declares egress: the hosts a run may reach, empty for none (SEC-31a).");
  const hosts = new Set<string>();
  const secrets = new Set<string>();
  for (const entry of egress as unknown[]) {
    const fields = typeof entry === "object" && entry !== null ? (entry as Record<string, unknown>) : {};
    const host = fields["host"];
    if (typeof host !== "string" || !SANDBOX_EGRESS_HOST.test(host)) {
      fail(`sandbox_run's egress names a host as a lower-case hostname with no scheme, port or path, got ${JSON.stringify(host)} (SEC-31a).`);
    }
    if (hosts.has(host)) fail(`sandbox_run's egress names ${host} twice (SEC-31a).`);
    hosts.add(host);
    const secret = fields["secret"];
    if (secret === undefined) continue;
    if (typeof secret !== "string" || !SANDBOX_SECRET_NAME.test(secret)) {
      fail("sandbox_run's egress names a secret by its configuration accessor name, never its value (SEC-31a, SEC-04).");
    }
    if (secrets.has(secret)) {
      fail(`sandbox_run names the secret ${secret} towards two hosts: a named secret is substituted towards its one declared host (SEC-31a).`);
    }
    secrets.add(secret);
  }
}

/**
 * `DATA-23`, `SEC-23`, `SEC-29`, `CAP-15`(a), `CAP-16`, `CAP-17`. A capability
 * touching a stored file names a sound file kind in its own domain and
 * declares at least the kind's data class; one issuing a presigned link is
 * never on `mcp`, and one issuing an upload link keeps a per-principal rate.
 */
function assertFileFacts(cap: Capability, fail: (msg: string) => never): void {
  const raw = cap as unknown as Record<string, unknown>;
  const link = raw["presigned_link"];
  if (link !== undefined && !(PRESIGNED_LINKS as readonly unknown[]).includes(link)) {
    fail(`presigned_link "${String(link)}" is not one of ${JSON.stringify(PRESIGNED_LINKS)} (SEC-29).`);
  }
  const intake = raw["file_intake"];
  if (intake !== undefined && !(FILE_INTAKE_FACTS as readonly unknown[]).includes(intake)) {
    fail(`file_intake "${String(intake)}" is not one of ${JSON.stringify(FILE_INTAKE_FACTS)} (SEC-29).`);
  }
  if (raw["file_kind"] === undefined) {
    if (link !== undefined) {
      fail("presigned_link is declared with no file_kind: a link is issued for one kind of stored file (SEC-29, DATA-23).");
    }
    if (intake !== undefined) {
      fail("file_intake is declared with no file_kind: an upload ticket is issued for one kind of file (SEC-29, MCP-33).");
    }
    return;
  }
  if (intake !== undefined) assertFileIntake(cap, fail);
  assertFileKind(raw["file_kind"], fail);
  const kind = raw["file_kind"];
  const domain = domainOf(cap.resource_type);
  const kindDomain = domainOf(kind.resource_type);
  if (domain !== kindDomain) {
    fail(
      `file kind "${kind.name}" belongs to records of "${kind.resource_type}", in domain "${kindDomain}", and ` +
        `this capability is in "${domain}": a stored file lives in its own domain's files table (DATA-23, DATA-05).`,
    );
  }
  if (!atLeast(cap.data_class, kind.data_class)) {
    fail(
      `data_class "${cap.data_class}" is below file kind "${kind.name}"'s "${kind.data_class}": a capability ` +
        `touching a stored file declares at least its class (CAP-16, DATA-23).`,
    );
  }
  const visibility = cap.visibility;
  // `SEC-29`: an idempotent store keeps the output, and the output is the link.
  if (link !== undefined && cap.idempotency === "key") {
    fail(
      `this issues a presigned ${String(link)} link, a bearer credential, and declares idempotency "key", ` +
        "which stores the output -- the link itself -- in the idempotency table. Drop the idempotency key (SEC-29).",
    );
  }
  // The owner form governs the capability's own resource type, whose domain is the kind's (above).
  if (visibility !== undefined && !("none" in visibility) && !("owner" in visibility)) {
    const governed = visibility.resource === kind.resource_type || `${domain}.${visibility.resource}` === kind.resource_type;
    if (!governed) {
      fail(
        `visibility is declared on "${visibility.resource}", and file kind "${kind.name}" is governed by ` +
          `"${kind.resource_type}": a stored file is seen by whoever sees its record, so visibility names that ` +
          "record (DATA-23, CAP-19).",
      );
    }
  }
  if (link === undefined) return;
  if ((cap.surfaces ?? defaultSurfaces(cap)).includes("mcp")) {
    fail(
      `this issues a presigned ${String(link)} link, a bearer credential, and is offered on "mcp", where the link ` +
        "would land in the host's transcript. Declare surfaces without \"mcp\" (CAP-15(a), SEC-29).",
    );
  }
  if (link === "upload" && cap.rate_limit !== undefined && "none" in cap.rate_limit) {
    fail(
      "this issues an upload link and opts out of its per-principal rate limit: the reserve is held to one, " +
        "30/minute when none is declared (CAP-17, DATA-23).",
    );
  }
}

/**
 * `SEC-29`, `MCP-33`, `CAP-15`(a), `CAP-17`. An upload ticket issuer is on
 * `mcp` alone, issues no presigned link besides, stores no output, and keeps
 * its per-principal rate.
 */
function assertFileIntake(cap: Capability, fail: (msg: string) => never): void {
  const surfaces = cap.surfaces ?? defaultSurfaces(cap);
  if (surfaces.length !== 1 || surfaces[0] !== "mcp") {
    fail(
      `this issues an upload ticket and is offered on ${JSON.stringify(surfaces)}: a ticket goes to the AI app's ` +
        'sandbox that uploads the file, and nowhere else. Declare surfaces ["mcp"] (CAP-15(a), SEC-29).',
    );
  }
  if (cap.presigned_link !== undefined) {
    fail("this issues an upload ticket and a presigned link: a store link never reaches mcp. Declare one (SEC-29).");
  }
  if (cap.idempotency === "key") {
    fail(
      'this issues an upload ticket, a bearer credential, and declares idempotency "key", which stores the output -- ' +
        "the ticket itself -- in the idempotency table. Drop the idempotency key (SEC-29).",
    );
  }
  if (cap.rate_limit !== undefined && "none" in cap.rate_limit) {
    fail("this issues an upload ticket and opts out of its per-principal rate limit, 30/minute when none is declared (CAP-17, SEC-29).");
  }
}

/** The descriptor text a fact comes from, for a refusal message. */
function describeFact(fact: SurfaceFact): string {
  if (fact === "confirmed_by_app") return 'confirmed_by "app"';
  if (fact === "confirmed_by_host") return 'confirmed_by "host"';
  return `side_effects "${fact}"`;
}

/** `AUD-16`. Read through `unknown`, because a JavaScript caller can put anything here. */
function assertAuditState(cap: Capability, fail: (msg: string) => never): void {
  const state: unknown = cap.audit_state;
  if (state === null || typeof state !== "object" || Array.isArray(state)) {
    fail("audit_state must be a declaration object (AUD-16).");
  }
  const declaration = state as Record<string, unknown>;
  const fields = declaration["fields"];
  if (!Array.isArray(fields) || fields.length === 0) {
    fail("audit_state.fields names at least one changed field (AUD-16).");
  }
  const named = new Set<string>();
  for (const field of fields as unknown[]) {
    if (!filled(field)) fail("audit_state.fields names each changed field as a non-empty string (AUD-16).");
    const name = field as string;
    if (named.has(name)) fail(`audit_state.fields names "${name}" more than once (AUD-16).`);
    if (name.length > AUDIT_INGEST_CAPS.reason) {
      fail(
        `audit_state.fields names "${name}", over the ${AUDIT_INGEST_CAPS.reason}-character ` +
          "digest-key cap (AUD-16).",
      );
    }
    named.add(name);
  }
  const before = declaration["before"];
  const after = declaration["after"];
  if (before === undefined && after === undefined) {
    fail("audit_state declares no side to digest: name `before`, `after`, or both (AUD-16).");
  }
  for (const [side, reader] of [["before", before], ["after", after]] as const) {
    if (reader !== undefined && typeof reader !== "function") {
      fail(`audit_state.${side} must be a function that supplies a record (AUD-16).`);
    }
  }
  const addendum = declaration["addendum"];
  if (addendum !== undefined) {
    const reason =
      addendum === null || typeof addendum !== "object"
        ? undefined
        : (addendum as Record<string, unknown>)["reason"];
    if (!filled(reason)) {
      fail(
        "audit_state.addendum carries its reason in the field, naming the " +
          "fields and the retention promise that covers them (AUD-16).",
      );
    }
  }
  if (cap.data_class === "restricted" && addendum === undefined) {
    fail(
      'data_class "restricted" cannot declare audit_state without the AUD-16 ' +
        "addendum: a restricted field's hash is a restricted record of that " +
        "field. Declare audit_state.addendum, or do not digest this capability.",
    );
  }
  if (cap.audit === "none") {
    fail(
      'audit "none" cannot declare audit_state: the opt-out suppresses the ' +
        "success row the digest would ride (CAP-09, AUD-16).",
    );
  }
}

/** `CAP-21`, `ERR-03`. */
function assertFailureStates(states: unknown, fail: (msg: string) => never): void {
  if (!Array.isArray(states)) {
    fail("failure_states is a list of { code, status, when }. Omit it when there are none (CAP-21).");
  }
  const seenCodes = new Set<string>();
  for (const state of states as FailureState[]) {
    if (!filled(state.code)) fail("a failure_states entry names its code (CAP-21).");
    if (seenCodes.has(state.code)) fail(`failure_states declares "${state.code}" more than once (CAP-21).`);
    seenCodes.add(state.code);
    if (!filled(state.when)) {
      fail(
        `failure_states entry "${state.code}" needs a one-line "when": a code with ` +
          `no condition beside it is a code nobody can act on (CAP-21).`,
      );
    }
    if (!Number.isInteger(state.status) || state.status < 400 || state.status > 599) {
      fail(
        `failure_states entry "${state.code}" declares status ${String(state.status)}, ` +
          `which is not a failure status (ERR-03).`,
      );
    }
    const standard: number | undefined = isLineageRefusalCode(state.code)
      ? LINEAGE_REFUSAL_STATUS[state.code]
      : STATUS_BY_CODE[state.code as keyof typeof STATUS_BY_CODE];
    if (standard === undefined) {
      if (!APP_CODE_PATTERN.test(state.code)) {
        fail(
          `failure_states entry "${state.code}" is neither a standard code nor an ` +
            `app-specific <app>.<code> (ERR-03).`,
        );
      }
    } else if (standard !== state.status) {
      fail(
        `failure_states declares "${state.code}" with status ${String(state.status)}, ` +
          `and ERR-03 maps that code to ${String(standard)}.`,
      );
    }
  }
}

/** `JWT-12`: lowercase app, then a verb or a `<resource>.<verb>`. */
const SCOPE_PATTERN = /^[a-z][a-z0-9-]*:[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)?$/;

const REST_METHODS = ["GET", "POST", "PATCH", "PUT", "DELETE"] as const;

/** `API-07`. */
const REST_SUCCESS_STATUSES = [200, 201, 202, 204] as const;

function hasNoFields(output: z.ZodType): boolean {
  const type = zodDef(output)?.["type"];
  if (type === "null" || type === "void" || type === "undefined") return true;
  if (type !== "object") return false;
  const shape = (output as unknown as { shape?: Record<string, unknown> }).shape;
  return shape !== undefined && Object.keys(shape).length === 0;
}

/** A path template with its parameter names erased: `/v1/firms/{id}` → `/v1/firms/{}`. */
export function erasedPathTemplate(path: string): string {
  return path.replace(/\{[A-Za-z0-9_]+\}/g, "{}");
}

/** `API-03`, `API-05`, `API-06`, `API-07`. */
function assertRestBinding(cap: Capability, fail: (msg: string) => never): void {
  const rest: unknown = cap.rest;
  if (rest === null || typeof rest !== "object") fail("rest is { method, path, success? } (CAP-13).");
  const { method, path } = rest as { method: unknown; path: unknown };
  if (!(REST_METHODS as readonly unknown[]).includes(method)) {
    fail(`rest.method "${String(method)}" is not one of ${JSON.stringify(REST_METHODS)} (API-06).`);
  }
  if (typeof path !== "string" || !path.startsWith("/v1/")) {
    fail(`rest.path must start with /v1/ (API-03). Got "${String(path)}".`);
  }
  const segments = (path as string).slice("/v1/".length).split("/");
  if (segments.some((segment) => segment === "")) {
    fail(`rest.path "${String(path)}" has an empty segment (API-03).`);
  }
  const badSegment = segments.find(
    (segment) => !/^[A-Za-z0-9_-]+$/.test(segment) && !/^\{[A-Za-z0-9_]+\}$/.test(segment),
  );
  if (badSegment !== undefined) {
    fail(
      `rest.path "${String(path)}" has the segment "${badSegment}": a segment is a literal ` +
        "of letters, digits, '_' and '-', or a whole {name} parameter (API-03).",
    );
  }
  const params = segments.filter((segment) => /^\{[A-Za-z0-9_]+\}$/.test(segment)).length;
  if (params > 2 || segments.length > 4) {
    fail(
      `rest.path "${String(path)}" nests more than one level: address the leaf ` +
        `directly and filter by parent with a query parameter (API-05).`,
    );
  }
  const success = (rest as { success?: unknown }).success;
  if (success !== undefined) {
    if (!(REST_SUCCESS_STATUSES as readonly unknown[]).includes(success)) {
      fail(`rest.success ${String(success)} is not one of ${JSON.stringify(REST_SUCCESS_STATUSES)} (API-07).`);
    }
    if (success === 204 && cap.output instanceof z.ZodType && !hasNoFields(cap.output)) {
      fail("rest.success 204 sends no body, and the output schema has fields (API-07).");
    }
  }
  if (method === "GET" && writes(cap)) {
    fail("rest.method GET never mutates, and side_effects declares a write (API-06).");
  }
  if (method === "GET" && cap.invokes_destructive === true) {
    fail("rest.method GET never mutates, and invokes_destructive says it can run a destructive capability (API-06, CAP-08).");
  }
  if ((method === "PUT" || method === "PATCH" || method === "DELETE") && !writes(cap)) {
    fail(`rest.method ${String(method)} changes a record, and side_effects declares no write (API-06).`);
  }
}

/** `CAP-25`. */
function assertBatch(cap: Capability, fail: (msg: string) => never): void {
  if (cap.max_batch !== undefined && (!Number.isInteger(cap.max_batch) || cap.max_batch < 1)) {
    fail(`max_batch is a positive whole number of items. Got ${String(cap.max_batch)} (CAP-25).`);
  }
  if (cap.max_batch !== undefined && cap.batch_path === undefined) {
    fail("max_batch requires batch_path naming the input array it bounds (CAP-25).");
  }
  if (cap.batch_path !== undefined && cap.max_batch === undefined) {
    fail("batch_path is declared only with max_batch (CAP-25).");
  }
  if (cap.batch_path === undefined) return;
  if (!filled(cap.batch_path)) fail("batch_path names the input array max_batch bounds (CAP-25).");
  const atBatch = inputSchemaAtPath(cap.input, cap.batch_path);
  const batchSchema = "schema" in atBatch ? atBatch.schema : undefined;
  if (batchSchema === undefined || batchSchema["type"] !== "array") {
    fail(`batch_path "${cap.batch_path}" does not name an array in the input schema (CAP-25).`);
  }
  if (batchSchema?.["maxItems"] !== undefined) {
    fail(
      `batch_path "${cap.batch_path}" has a schema maximum. Remove it and spell the ` +
        `bound once as max_batch, which refuses at step 3 with 429 rather than at ` +
        `validation with 422 (CAP-25).`,
    );
  }
}

/** One scope a descriptor admits a caller on, and the class of what that scope reaches (`JWT-15a`). */
interface ScopeUse {
  scope: string;
  restricted: boolean;
  data_class: DataClass;
  holder: string;
}

function scopeUses(cap: {
  name: string;
  data_class: DataClass;
  required_scope?: string;
  search?: SearchDeclaration;
  watch?: WatchDeclaration;
}): ScopeUse[] {
  if (cap.search !== undefined) {
    return cap.search.resource_types.map((type) => ({
      scope: type.read_scope,
      restricted: type.data_class === "restricted",
      data_class: type.data_class,
      holder: `${cap.name}'s resource type ${type.resource_type}`,
    }));
  }
  if (cap.watch !== undefined) {
    // The change read contributes no scope of its own (`CAP-29`): every scope
    // it watches is a registered read capability's, judged when that
    // capability registered. Its own class is internal, so it is no data read.
    return [];
  }
  if (cap.required_scope === undefined) return [];
  return [
    { scope: cap.required_scope, restricted: cap.data_class === "restricted", data_class: cap.data_class, holder: cap.name },
  ];
}

/** Set by `Registry`'s static block: the one way a descriptor carrying `search` is registered. */
let registerSearch: (target: Registry, cap: SearchCapability) => RegisteredCapability;

/** Set by `Registry`'s static block: the one way a descriptor carrying `watch` is registered (`CAP-29`). */
let registerWatch: (target: Registry, cap: WatchCapability) => RegisteredCapability;

/** The registry each registered capability is in, so the pipeline reads the app's search from the capability it runs. */
const homes = new WeakMap<object, Registry>();

/** Set by `Registry`'s static block: the resource types the registry's search names, where it defines one. */
let searchableIn: (target: Registry) => ReadonlySet<string> | undefined;

/** Set by `Registry`'s static block: whether the registry defines the change read (`CAP-29`). */
let watchesIn: (target: Registry) => boolean;

/** Set by `Registry`'s static block: a derived type's remover, which no other reader of the registry reaches (`DATA-25`). */
let removerIn: (target: Registry, resourceType: string) => DerivedRemover | undefined;

/** Set by `Registry`'s static block: the one way a domain's `erase_derived` is registered (`DATA-20a`). */
let registerDerivedErasure: (target: Registry, cap: Capability, domain: string, transcripts: boolean) => RegisteredCapability;

/** `SEC-08`. The tag a derived record's text leaves every surface wrapped in (`DATA-25`). */
export const LEARNED_TAG = "learned";

/**
 * `DATA-25`. Removes the named records of one derived type in the caller's
 * unit (`ctx.db`) and answers how many it removed. Run only by the derived
 * erasure, never by a surface.
 */
export type DerivedRemover = (ids: readonly string[], ctx: InvocationContext) => Promise<number>;

/** `DATA-25`. A resource type whose rows learning writes produce, as the registry shows it: the remover withheld. */
export interface DerivedType {
  readonly domain: string;
  readonly resource_type: QualifiedResourceType;
  /** One fixed class: a source above it is refused, never stored above its type. */
  readonly data_class: DataClass;
  /**
   * `DATA-26`: present, and `true`, on a generated document's type alone,
   * whose every record is written with lineage, agent or none.
   */
  readonly generated_document?: true;
}

/** A derived type as the snapshot lists it (`DATA-25`, `DATA-20a`). */
export interface SerializedDerivedType {
  resource_type: string;
  domain: string;
  data_class: DataClass;
  /** The types a record of it may be made from that an erasure path erases, sorted. */
  source_types: string[];
  /** Only on a generated document's type (`DATA-26`). */
  generated_document?: true;
}

/** What `registerDerivedType` takes. */
export interface DerivedTypeRegistration extends DerivedType {
  /**
   * Removes the named records in the caller's unit. Only a derived erasure
   * runs it, and `defineEraseDerived` refuses a domain with a type that has
   * none, so an app whose registry writes no lineage may leave it out.
   */
  readonly remover?: DerivedRemover;
}

/**
 * `DATA-25`. An agent definition as the registry holds it: the name and the
 * read set (`AgentDefinition` satisfies it). Its presence is what lets the
 * agent act surface write lineage.
 */
export interface RegistryAgentDefinition {
  readonly name: string;
  readonly read_set: { readonly resource_types: readonly string[] };
}

/** An agent definition as the snapshot lists it on each row (`DATA-25`, `DATA-20a`). */
export interface SerializedAgentDefinition {
  name: string;
  read_set: { resource_types: string[] };
}

/** `CAP-27`'s domain, as a resource type's prefix holds it. */
const DOMAIN_PATTERN = /^[a-z][a-z0-9-]*$/;

/** The field no learning capability's input holds at any depth (`CAP-08`, `DATA-25`). */
const LINEAGE_FIELD = "lineage";

function lineageField(def: Record<string, unknown>): string | undefined {
  if (def["type"] !== "object") return undefined;
  const shape = def["shape"];
  return typeof shape === "object" && shape !== null && Object.hasOwn(shape, LINEAGE_FIELD) ? "a lineage field" : undefined;
}

export class Registry {
  readonly #caps = new Map<string, RegisteredCapability>();
  #searchable: ReadonlySet<string> | undefined;
  /** `CAP-29`. Whether this app registers a change read, so its writes leave one mark each (`DATA-14`). */
  #watched = false;
  /** `DATA-23`. Each file kind's one declaration, by name, as its first capability registered it. */
  readonly #fileKinds = new Map<string, { holder: string; declared: string }>();
  /** `CAP-14`. The app's compatibility level, declared once at composition. */
  #compatLevel = 1;
  #compatLevelSet = false;
  /** `DATA-25`. Each derived type by resource type, its remover beside it where it declared one. */
  readonly #derived = new Map<string, { type: DerivedType; remover: DerivedRemover | undefined }>();
  /** `DATA-25`. Each agent definition by name, in registration order. */
  readonly #agents = new Map<string, SerializedAgentDefinition>();

  static {
    registerSearch = (target, cap) => target.#register({ ...cap } as unknown as Capability);
    registerWatch = (target, cap) => target.#register({ ...cap } as unknown as Capability);
    searchableIn = (target) => target.#searchable;
    watchesIn = (target) => target.#watched;
    removerIn = (target, resourceType) => target.#derived.get(resourceType)?.remover;
    registerDerivedErasure = (target, cap, domain, transcripts) => {
      const held = [...target.#derivedErasure].find(([, of]) => of.domain === domain);
      if (held !== undefined) throw new Error(`${cap.name}: the domain ${domain} already defines its derived erasure, ${held[0]} (DATA-20a).`);
      if (target.#derivedTypesOf(domain).length === 0 && !transcripts) {
        throw new Error(
          `${cap.name}: the domain ${domain} registers its derived types before its derived erasure, which walks them, or the erasure removes the app's transcript rows (DATA-20a, DATA-25).`,
        );
      }
      const bare = target.#derivedTypesOf(domain).filter((type) => target.#derived.get(type.resource_type)?.remover === undefined);
      if (bare.length > 0) {
        throw new Error(
          `${cap.name}: the derived erasure walks ${bare.map((type) => type.resource_type).join(", ")}, registered with no remover; declare one on each, (ids, ctx) => count removed (DATA-20a, DATA-25).`,
        );
      }
      const registered = target.#register(cap);
      target.#derivedErasure.set(cap.name, { domain, transcripts });
      return registered;
    };
  }

  /** `DATA-20a`. Each domain's `erase_derived`, by capability name: its domain, and whether it removes transcript rows. */
  readonly #derivedErasure = new Map<string, { domain: string; transcripts: boolean }>();

  #derivedTypesOf(domain: string): DerivedType[] {
    return this.derivedTypes().filter((type) => type.domain === domain);
  }

  /** `DATA-20a`. The domain whose derived erasure `name` is, where it is one. */
  derivedErasureDomain(name: string): string | undefined {
    return this.#derivedErasure.get(name)?.domain;
  }

  /**
   * `DATA-20a`. The derived erasures the pipeline chains after the erasure
   * path `name`'s handler, in the order they were defined: each whose
   * `source_types` hold the path's resource type, and the one whose
   * `derived_types` hold it where that is a derived type. Empty for a
   * capability that is not destructive or is itself a derived erasure.
   */
  derivedErasuresOf(name: string): RegisteredCapability[] {
    const cap = this.#caps.get(name);
    if (cap === undefined || !cap.side_effects.includes("destructive") || this.#derivedErasure.has(name)) return [];
    const chain: RegisteredCapability[] = [];
    for (const erasure of this.#derivedErasure.keys()) {
      const reach = this.#serializeDerivedErasure(erasure);
      const registered = this.#caps.get(erasure);
      if (reach === null || registered === undefined) continue;
      if (reach.source_types.includes(cap.resource_type) || reach.derived_types.includes(cap.resource_type)) chain.push(registered);
    }
    return chain;
  }

  /**
   * `DATA-25`. Registers the app's agent definitions, by name, each once: an
   * app that runs agent tasks registers every definition it runs, and the
   * pipeline refuses a learning write carrying lineage on a registry that
   * holds none, so lineage is written only where the snapshot shows agents.
   */
  registerAgentDefinitions(definitions: readonly RegistryAgentDefinition[]): void {
    if (!Array.isArray(definitions)) throw new Error("registerAgentDefinitions takes a list of agent definitions (DATA-25).");
    for (const definition of definitions as readonly unknown[]) {
      const raw = (typeof definition === "object" && definition !== null ? definition : {}) as Partial<RegistryAgentDefinition>;
      const types = raw.read_set?.resource_types;
      if (typeof raw.name !== "string" || raw.name === "" || !Array.isArray(types) || types.some((type) => typeof type !== "string")) {
        throw new Error("An agent definition registered on the registry names itself and its read set's resource types (DATA-25, CAP-30e).");
      }
      if (this.#agents.has(raw.name)) throw new Error(`${raw.name}: the agent definition is already registered (DATA-25).`);
      this.#agents.set(raw.name, { name: raw.name, read_set: { resource_types: [...new Set(types)].sort(byCodePoint) } });
    }
  }

  /** `DATA-25`. The registered agent definitions, sorted by name. */
  agentDefinitions(): SerializedAgentDefinition[] {
    return [...this.#agents.values()].sort((a, b) => byCodePoint(a.name, b.name)).map((agent) => structuredClone(agent));
  }

  /**
   * `DATA-25`. Registers a resource type whose rows learning writes produce,
   * before any learning capability names it. `defineDerivedRecord` calls it;
   * the erasure of every source walks what it registered.
   */
  registerDerivedType(registration: DerivedTypeRegistration): DerivedType {
    const raw = (typeof registration === "object" && registration !== null ? { ...registration } : {}) as Partial<DerivedTypeRegistration>;
    const { domain, resource_type: resourceType, data_class: dataClass, remover, generated_document: generated } = raw;
    if (typeof domain !== "string" || !DOMAIN_PATTERN.test(domain)) {
      throw new Error(`A derived type names its domain: lowercase letters, digits and '-', starting with a letter; received "${String(domain)}" (DATA-25, CAP-27).`);
    }
    if (typeof resourceType !== "string" || !RESOURCE_TYPE_PATTERN.test(resourceType) || !resourceType.startsWith(`${domain}.`)) {
      throw new Error(`The derived type "${String(resourceType)}" is no <domain>.<resource> of the domain "${domain}" (DATA-25, CAP-27).`);
    }
    if (!isDataClass(dataClass)) {
      throw new Error(`${resourceType}: a derived type declares one data class of ${JSON.stringify(DATA_CLASS_ORDER)} (DATA-25, CAP-16).`);
    }
    if (remover !== undefined && typeof remover !== "function") {
      throw new Error(`${resourceType}: a derived type's remover is (ids, ctx) => count removed, which the derived erasure runs (DATA-25, DATA-20a).`);
    }
    if (generated !== undefined && generated !== true) {
      throw new Error(`${resourceType}: generated_document is true on a generated document's type alone (DATA-26).`);
    }
    if (this.#derived.has(resourceType)) {
      throw new Error(`${resourceType}: the derived type is already registered; a domain registers each one once (DATA-25).`);
    }
    const erasure = [...this.#derivedErasure].find(([, of]) => of.domain === domain);
    if (erasure !== undefined) {
      throw new Error(
        `${resourceType}: the domain's derived erasure ${erasure[0]} is already defined, and takes its class and its walk from the types registered before it; register the domain's derived types before defineEraseDerived (DATA-20a, CAP-16).`,
      );
    }
    const searched = this.search()?.search?.resource_types.find((type) => type.resource_type === resourceType);
    if (searched !== undefined && (searched.external_text !== LEARNED_TAG || searched.data_class !== dataClass)) {
      throw new Error(
        `${resourceType}: the app's search lists the derived type with external_text ${JSON.stringify(searched.external_text ?? null)} ` +
          `at "${searched.data_class}"; a derived record's text is ingested external text, wrapped "${LEARNED_TAG}", at its one class (SEC-08, DATA-25).`,
      );
    }
    const type: DerivedType = Object.freeze({
      domain,
      resource_type: resourceType as QualifiedResourceType,
      data_class: dataClass,
      ...(generated === true ? { generated_document: true as const } : {}),
    });
    this.#derived.set(resourceType, { type, remover });
    return type;
  }

  /** `DATA-25`. Every derived type, sorted by resource type. */
  derivedTypes(): DerivedType[] {
    return [...this.#derived.values()].map((entry) => entry.type).sort((a, b) => byCodePoint(a.resource_type, b.resource_type));
  }

  /** `DATA-25`. The derived type registered under `resourceType`, where one is. */
  derivedType(resourceType: string): DerivedType | undefined {
    return this.#derived.get(resourceType)?.type;
  }

  /**
   * `DATA-25`. The class a record of `resourceType` carries as a learning
   * write's source: a derived type's own, else the highest any capability on
   * it declares (one touching a stored file aside, as `#assertFileKindClass`
   * reads it) or the app's search lists it at. `undefined` for a type this
   * app's registry holds nowhere: another app's.
   */
  sourceClass(resourceType: string): DataClass | undefined {
    const derived = this.#derived.get(resourceType);
    if (derived !== undefined) return derived.type.data_class;
    const classes: DataClass[] = [];
    for (const cap of this.#caps.values()) {
      if (cap.resource_type === resourceType && cap.file_kind === undefined) classes.push(cap.data_class);
      for (const type of cap.search?.resource_types ?? []) {
        if (type.resource_type === resourceType) classes.push(type.data_class);
      }
    }
    return classes.reduce<DataClass | undefined>((high, next) => (high === undefined || atLeast(next, high) ? next : high), undefined);
  }

  /** `DATA-25`. The resource types a record of `dataClass` may be derived from: every type this app holds at or below it, sorted. */
  sourceTypes(dataClass: DataClass): string[] {
    const types = new Set<string>(this.#derived.keys());
    for (const cap of this.#caps.values()) {
      types.add(cap.resource_type);
      for (const type of cap.search?.resource_types ?? []) types.add(type.resource_type);
    }
    return [...types].filter((type) => {
      const held = this.sourceClass(type);
      return held !== undefined && atLeast(dataClass, held);
    }).sort(byCodePoint);
  }

  /**
   * `CAP-08`, `DATA-25`. A learning capability names its derived type as its
   * `resource_type`, registered first; takes its lineage from `ctx.lineage`,
   * so its input holds no lineage field; names its record so the runtime
   * writes the rows; declares the three refusals; and touches its type's class.
   */
  #assertLearning(cap: Capability): void {
    if (!cap.side_effects.includes("learning")) return;
    const derived = this.#derived.get(cap.resource_type);
    if (derived === undefined) {
      throw new Error(
        `${cap.name}: side_effects "learning" names its derived type as its resource_type, and "${cap.resource_type}" is ` +
          "no type registered on this registry. Call defineDerivedRecord() for it before the capability (DATA-25, CAP-08).",
      );
    }
    const field = firstSchema(cap.input, "", newWalk(), lineageField);
    if (field !== undefined) {
      throw new Error(
        `${cap.name}: the input schema holds ${field.what} at ${field.at}. A learning write's lineage is the runtime's, ` +
          "read from ctx.lineage, never named by the model or an input (CAP-08, DATA-25).",
      );
    }
    if (cap.resource_id === undefined && cap.resource_id_path === undefined) {
      throw new Error(
        `${cap.name}: a learning write names the record it writes, by resource_id or resource_id_path, so the runtime ` +
          "records its lineage (DATA-25).",
      );
    }
    const declared = new Map((cap.failure_states ?? []).map((state) => [state.code, state.status]));
    const missing = Object.keys(LINEAGE_REFUSAL_STATUS).filter((code) => !declared.has(code));
    if (missing.length > 0) {
      throw new Error(
        `${cap.name}: a learning write declares the refusals of its lineage in failure_states; ${missing.join(", ")} ` +
          "is missing. Spread LEARNING_FAILURE_STATES into it (DATA-25, CAP-21).",
      );
    }
    if (!atLeast(cap.data_class, derived.type.data_class)) {
      throw new Error(
        `${cap.name}: data_class "${cap.data_class}" is below its derived type's "${derived.type.data_class}", ` +
          "which it writes (CAP-16, DATA-25).",
      );
    }
  }

  /**
   * `DATA-20a`. An erasure path's derived erasures are the registry's to
   * chain (`derivedErasuresOf`), so a descriptor naming them by hand is
   * refused rather than read beside the chain.
   */
  #assertErasesDerived(cap: Capability): void {
    if (!Object.hasOwn(cap, "erases_derived")) return;
    throw new Error(
      `${cap.name}: erases_derived is no descriptor field. The pipeline chains every derived erasure that reaches the path's resource type after its handler; drop the field and the handler's own invokes of erase_derived (DATA-20a).`,
    );
  }

  /**
   * `DATA-20a`: the derived types a domain's erasure walks, and every type
   * their records may be made from but those; one that removes transcript
   * rows also reaches every type an agent definition's read set names.
   */
  #serializeDerivedErasure(name: string): NonNullable<SerializedCapability["derived_erasure"]> | null {
    const erasure = this.#derivedErasure.get(name);
    if (erasure === undefined) return null;
    const derived = this.#derivedTypesOf(erasure.domain);
    const sources = new Set<string>();
    for (const type of derived) for (const source of this.#erasedSourceTypes(type.data_class)) sources.add(source);
    if (erasure.transcripts) {
      // A transcript row holds whatever an agent task read, at any class.
      const erasable = new Set(this.#erasedSourceTypes("restricted"));
      for (const agent of this.#agents.values()) for (const type of agent.read_set.resource_types) if (erasable.has(type)) sources.add(type);
    }
    return { source_types: [...sources].sort(byCodePoint), derived_types: derived.map((type) => type.resource_type), transcripts: erasure.transcripts };
  }

  /** `DATA-20a`. The types a record of `dataClass` may be made from that an erasure path erases. */
  #erasedSourceTypes(dataClass: DataClass): string[] {
    // Not a source: a derived record is erased by the walk, and an erasure's own resource type names no record.
    const excluded = new Set<string>([...this.#derived.keys(), ...[...this.#derivedErasure.keys()].map((cap) => this.#caps.get(cap)?.resource_type ?? "")]);
    return this.sourceTypes(dataClass).filter((source) => !excluded.has(source));
  }

  /** `DATA-25`, `DATA-20a`. Every derived type as the snapshot lists it on each row. */
  #serializeDerivedTypes(): SerializedDerivedType[] {
    return this.derivedTypes().map((type) => ({
      resource_type: type.resource_type,
      domain: type.domain,
      data_class: type.data_class,
      source_types: this.#erasedSourceTypes(type.data_class),
      ...(type.generated_document === true ? { generated_document: true as const } : {}),
    }));
  }

  /** `SEC-08`, `DATA-25`. The app's search lists a derived type wrapped `learned`, and as the class it was registered at. */
  #assertDerivedSearched(cap: Capability): void {
    const search = (cap as { search?: SearchDeclaration }).search;
    for (const type of search?.resource_types ?? []) {
      const derived = this.#derived.get(type.resource_type);
      if (derived === undefined) continue;
      if (type.external_text !== LEARNED_TAG) {
        throw new Error(
          `${cap.name}: the derived type "${type.resource_type}" is listed with external_text ${JSON.stringify(type.external_text ?? null)}; ` +
            `a derived record's text is ingested external text, wrapped "${LEARNED_TAG}" (SEC-08, DATA-25).`,
        );
      }
      if (type.data_class !== derived.type.data_class) {
        throw new Error(
          `${cap.name}: the derived type "${type.resource_type}" is listed as "${type.data_class}" and registered as ` +
            `"${derived.type.data_class}"; a derived type has one class (DATA-25, CAP-16).`,
        );
      }
    }
  }

  /** The handler is withheld (`CAP-02`). */
  define<I extends z.ZodType, O extends z.ZodType>(
    cap: Capability<I, O>,
  ): RegisteredCapability<I, O> {
    // Read once: every check and the registration see the one copy, so no field answers twice.
    const copy = (typeof cap === "object" && cap !== null ? { ...cap } : cap) as Capability<I, O>;
    if (typeof copy === "object" && copy !== null && (copy as { search?: unknown }).search !== undefined) {
      throw new Error(`${String(copy.name)}: the app's search is defined by defineSearch(), never by define() (CAP-20).`);
    }
    if (typeof copy === "object" && copy !== null && (copy as { watch?: unknown }).watch !== undefined) {
      throw new Error(
        `${String(copy.name)}: the change read is defined by defineListChanges(), never by define() (CAP-29).`,
      );
    }
    if (typeof copy === "object" && copy !== null && Object.hasOwn(copy, "derived_erasure")) {
      throw new Error(`${String(copy.name)}: a domain's derived erasure is defined by defineEraseDerived(), never by define() (DATA-20a).`);
    }
    return this.#register(copy);
  }

  /**
   * `CAP-14`, `API-15a`. The app's compatibility level, a positive integer
   * committed in the app's code and recorded in its snapshot. Called once at
   * composition; a second, different level is refused rather than a silent
   * overwrite of the level the snapshot check reads.
   */
  setCompatLevel(level: number): void {
    if (!Number.isSafeInteger(level) || level <= 0) {
      throw new Error(`compat_level must be a positive integer (CAP-14); received ${String(level)}.`);
    }
    if (this.#compatLevelSet && this.#compatLevel !== level) {
      throw new Error(
        `compat_level is already ${String(this.#compatLevel)}; the app sets it once at composition (CAP-14).`,
      );
    }
    this.#compatLevel = level;
    this.#compatLevelSet = true;
  }

  /** `CAP-14`. The level `setCompatLevel()` declared, else `1`. */
  get compatLevel(): number {
    return this.#compatLevel;
  }

  /** `CAP-20`. The app's search, where it defines one. */
  search(): RegisteredCapability | undefined {
    return this.all().find((cap) => cap.search !== undefined);
  }

  #register<I extends z.ZodType, O extends z.ZodType>(cap: Capability<I, O>): RegisteredCapability<I, O> {
    const declaredCap = cap as unknown as Capability;
    assertDescriptorComplete(declaredCap);
    const search = (cap as { search?: unknown }).search === undefined ? undefined : this.search();
    if (search !== undefined) {
      throw new Error(
        `${cap.name}: this app already defines its search, ${search.name}; an app defines at most one (CAP-20).`,
      );
    }
    const changeRead =
      (cap as { watch?: unknown }).watch === undefined
        ? undefined
        : this.all().find((other) => other.watch !== undefined);
    if (changeRead !== undefined) {
      throw new Error(
        `${cap.name}: this app already defines its change read, ${changeRead.name}; an app defines at most one (CAP-29).`,
      );
    }
    if (this.#caps.has(cap.name)) {
      throw new Error(`Duplicate capability: ${cap.name}`);
    }
    this.#assertWatchBacked(declaredCap);
    this.#assertLearning(declaredCap);
    this.#assertErasesDerived(declaredCap);
    this.#assertDerivedSearched(declaredCap);
    this.#assertRestrictedScopeOwn(declaredCap);
    const kind = this.#assertFileKindOne(declaredCap);
    this.#assertFileKindClass(declaredCap);
    const registered = conceal(resolveDefaults(cap));
    this.#assertRouteFree(registered as unknown as RegisteredCapability);
    this.#caps.set(cap.name, registered as unknown as RegisteredCapability);
    homes.set(registered, this);
    if (kind !== undefined && !this.#fileKinds.has(kind.name)) this.#fileKinds.set(kind.name, { holder: cap.name, ...kind });
    const declared = (registered as { search?: SearchDeclaration }).search;
    if (declared !== undefined) this.#searchable = new Set(declared.resource_types.map((type) => type.resource_type));
    if ((registered as { watch?: WatchDeclaration }).watch !== undefined) this.#watched = true;
    return registered;
  }

  /**
   * `CAP-29`. A watched type is one a read capability lists, and the watch
   * names that capability's `required_scope`: the scope a caller holds to read
   * the type is the scope that admits the change read for it. The capability
   * is registered first, so the declaration is checked against a fact that
   * already exists rather than against one a later load might bring.
   */
  #assertWatchBacked(cap: Capability): void {
    const watch = (cap as { watch?: WatchDeclaration }).watch;
    if (watch === undefined) return;
    const registered = [...this.#caps.values()];
    for (const type of watch.types) {
      const readers = registered.filter(
        (other) => other.resource_type === type.resource_type && other.side_effects.includes("read") && !writes(other),
      );
      const holder = readers.find((other) => other.required_scope === type.read_scope);
      if (holder !== undefined) continue;
      if (readers.length === 0) {
        throw new Error(
          `${cap.name}: the watched resource type "${type.resource_type}" has no read capability. ` +
            "Define the domain's list capability before the change read, so the watch names a scope " +
            "that already admits a read (CAP-29).",
        );
      }
      throw new Error(
        `${cap.name}: the watched resource type "${type.resource_type}" names the read scope ` +
          `"${type.read_scope}", which is no read capability's required_scope for it (` +
          `${readers.map((other) => `${other.name} names "${String(other.required_scope)}"`).join(", ")}; ` +
          "a watch entry names the scope the type's list capability requires (CAP-29).",
      );
    }
  }

  /**
   * `JWT-15a`. Judged against every capability already registered, so the
   * refusal falls on whichever of the two loads second. The app's search
   * holds one scope per resource type (`CAP-20`), and each is judged as a
   * capability's own is: against every other capability's scope, and against
   * the other types of the same search.
   */
  #assertRestrictedScopeOwn(cap: Capability): void {
    const own = scopeUses(cap);
    const others = [...this.#caps.values()].flatMap((other) => scopeUses(other));
    own.forEach((use, index) => {
      for (const other of [...others, ...own.slice(0, index)]) {
        if (other.scope !== use.scope || other.restricted === use.restricted) continue;
        const [restricted, open] = use.restricted ? [use, other] : [other, use];
        throw new Error(
          `${cap.name}: the scope "${use.scope}" is shared by ${restricted.holder}, which is ` +
            `restricted, and ${open.holder}, which is ${open.data_class}; a grant of the one would carry the ` +
            `other, so a restricted capability takes a scope no unrestricted one holds (JWT-15a).`,
        );
      }
    });
  }

  /**
   * `DATA-23`. Two capabilities naming one file kind name one declaration, so
   * the size, allowlist and scan stance confirm holds a file to are the ones
   * its link was issued under.
   */
  #assertFileKindOne(cap: Capability): { name: string; declared: string } | undefined {
    if (cap.file_kind === undefined) return undefined;
    const declared = JSON.stringify(serializeFileKind(cap.file_kind));
    const first = this.#fileKinds.get(cap.file_kind.name);
    if (first !== undefined && first.declared !== declared) {
      throw new Error(
        `${cap.name}: file kind "${cap.file_kind.name}" is declared differently by ${first.holder}; ` +
          "a domain declares each file kind once, with defineFileKind(), and every capability names that one (DATA-23).",
      );
    }
    return { name: cap.file_kind.name, declared };
  }

  /**
   * `DATA-23`, `CAP-16`. A file kind's class is at or above its governing
   * record's, read as the highest class any capability on that record's
   * resource type declares, those touching a file aside. Judged both ways, so the refusal falls on
   * whichever of the two loads second.
   */
  #assertFileKindClass(cap: Capability): void {
    const kinds = [...this.#caps.values()].flatMap((other) => (other.file_kind === undefined ? [] : [other.file_kind]));
    if (cap.file_kind !== undefined) kinds.push(cap.file_kind);
    // A capability touching a file may declare above the file's class, so it says nothing of the record's.
    const records = [...this.#caps.values(), cap].filter((other) => other.file_kind === undefined);
    for (const kind of kinds) {
      for (const record of records) {
        if (record.resource_type !== kind.resource_type || atLeast(kind.data_class, record.data_class)) continue;
        throw new Error(
          `${cap.name}: file kind "${kind.name}" is "${kind.data_class}", below "${record.data_class}", which ` +
            `${record.name} declares for its governing record "${kind.resource_type}": a stored file takes its ` +
            "record's class or a higher one (DATA-23, CAP-16).",
        );
      }
    }
  }

  /** `CAP-13`, `API-02`. A binding is one route whatever surfaces offer it. */
  #assertRouteFree(cap: RegisteredCapability): void {
    if (cap.rest === undefined) return;
    const route = `${cap.rest.method} ${erasedPathTemplate(cap.rest.path)}`;
    for (const other of this.#caps.values()) {
      if (other.rest === undefined) continue;
      if (`${other.rest.method} ${erasedPathTemplate(other.rest.path)}` === route) {
        throw new Error(
          `${cap.name}: rest ${cap.rest.method} ${cap.rest.path} is the route ${other.name} ` +
            `already binds (${other.rest.path}); parameter names do not distinguish routes (CAP-13).`,
        );
      }
    }
  }

  all(): RegisteredCapability[] {
    return [...this.#caps.values()];
  }

  get(name: string): RegisteredCapability | undefined {
    return this.#caps.get(name);
  }

  /** `CAP-15`. The capabilities `surface` offers: the one filter every adapter reads. */
  offeredOn(surface: Surface): RegisteredCapability[] {
    return this.all().filter((cap) => cap.surfaces.includes(surface));
  }

  /** `CAP-15`. The capability `name`, where `surface` offers it. */
  find(surface: Surface, name: string): RegisteredCapability | undefined {
    const cap = this.#caps.get(name);
    return cap?.surfaces.includes(surface) === true ? cap : undefined;
  }

  get size(): number {
    return this.#caps.size;
  }

  /** `CAP-21`, `CAP-24`. Not in `define()`, because load order varies. */
  unresolvedReferences(): { capability: string; field: "reversal" | "replaced_by"; target: string }[] {
    const out: { capability: string; field: "reversal" | "replaced_by"; target: string }[] = [];
    for (const cap of this.all()) {
      const reversal = cap.reversal;
      if (reversal !== undefined && "capability" in reversal && !this.#caps.has(reversal.capability)) {
        out.push({ capability: cap.name, field: "reversal", target: reversal.capability });
      }
      if (cap.replaced_by !== undefined && !this.#caps.has(cap.replaced_by)) {
        out.push({ capability: cap.name, field: "replaced_by", target: cap.replaced_by });
      }
    }
    return out;
  }

  /**
   * `CAP-34e`. Each money capability of direction `in` whose `reversal` names
   * a registered capability that is no `refund` money capability.
   */
  unrefundedCollections(): { capability: string; reversal: string }[] {
    const out: { capability: string; reversal: string }[] = [];
    for (const cap of this.all()) {
      if (cap.money_movement?.direction !== "in" || cap.reversal === undefined || !("capability" in cap.reversal)) continue;
      const named = this.#caps.get(cap.reversal.capability);
      if (named !== undefined && named.money_movement?.direction !== "refund") out.push({ capability: cap.name, reversal: named.name });
    }
    return out;
  }

  /** `SEC-34`. Capabilities writing the record an out's amount is read from, as their own or one they `touch`, that a cloud agent can reach. */
  agentReachableDeliveryWriters(): { capability: string; resource_type: string }[] {
    const deliveries = new Set(
      [...this.#caps.values()].flatMap((cap) => (cap.money_movement?.direction === "out" ? [cap.money_movement.payable.resource_type] : [])),
    );
    const out: { capability: string; resource_type: string }[] = [];
    for (const cap of this.#caps.values()) {
      // A money capability's own payable record is written under its money guards (`CAP-34`).
      if (cap.money_movement !== undefined || cap.agent_reachable === false || !cap.side_effects.includes("write")) continue;
      for (const resource_type of [cap.resource_type, ...(cap.touches ?? [])]) {
        if (deliveries.has(resource_type)) out.push({ capability: cap.name, resource_type });
      }
    }
    return out;
  }

  /** Call once every capability module is imported. */
  assertReferencesResolve(): void {
    const unrefunded = this.unrefundedCollections();
    if (unrefunded.length > 0) {
      const lines = unrefunded.map((u) => `${u.capability}.reversal names "${u.reversal}", which is no refund money capability`);
      throw new Error(`${lines.join("; ")} (CAP-34e, CAP-21).`);
    }
    const reachable = this.agentReachableDeliveryWriters();
    if (reachable.length > 0) {
      const lines = reachable.map((one) => `${one.capability} writes ${one.resource_type}, the record a payout's amount is read from, and a cloud agent can reach it`);
      throw new Error(`${lines.join("; ")}: it declares agent_reachable: false (SEC-34).`);
    }
    const unresolved = this.unresolvedReferences();
    if (unresolved.length === 0) return;
    const lines = unresolved.map(
      (u) => `${u.capability}.${u.field} names "${u.target}", which no capability declares`,
    );
    throw new Error(`${lines.join("; ")} (CAP-21, CAP-24).`);
  }

  /**
   * `CAP-15`, `MCP-15`. Every capability against every surface, with the fact
   * that decided, sorted by name: the committed answer to "why is this tool
   * here and that one not".
   */
  surfaceMatrix(): SurfaceMatrixRow[] {
    return this.all()
      .sort((a, b) => byCodePoint(a.name, b.name))
      .map((c) => {
        const derived = deriveSurfaces(c);
        const overridden = new Set(contradictedSurfaces(c, c.surfaces).map((x) => x.surface));
        const cell = (surface: Surface): SurfaceMatrixCell => {
          const offered = c.surfaces.includes(surface);
          const d: DerivedSurface = derived[surface];
          if (offered === d.offered) return { offered, fact: d.fact };
          return { offered, fact: overridden.has(surface) ? "surfaces_reason" : "declared" };
        };
        return {
          capability: c.name,
          rest: cell("rest"),
          mcp: cell("mcp"),
          ui: cell("ui"),
          job: cell("job"),
          cli: cell("cli"),
        };
      });
  }

  /** `DATA-25`: the learning write's derived type and the types its sources may be. */
  #serializeDerived(resourceType: string): NonNullable<SerializedCapability["derived"]> {
    const type = this.#derived.get(resourceType)?.type;
    if (type === undefined) throw new Error(`${resourceType}: a learning write's derived type is no longer registered (DATA-25).`);
    return { resource_type: type.resource_type, data_class: type.data_class, source_types: this.sourceTypes(type.data_class) };
  }

  /** The committed snapshot, defaults resolved so a moved default moves the file. */
  serialize(): SerializedCapability[] {
    const derivedTypes = this.#serializeDerivedTypes();
    const agents = this.agentDefinitions();
    const chainOf = (chain: RegisteredCapability[]): string[] | null => (chain.length === 0 ? null : chain.map((erasure) => erasure.name));
    return this.all()
      .sort((a, b) => byCodePoint(a.name, b.name))
      .map((c) => ({
        // The level repeats on each row, so the snapshot stays the list every
        // reader of it has always consumed (`CAP-14`).
        compat_level: this.#compatLevel,
        name: c.name,
        title: c.title,
        summary: c.summary,
        lifecycle: c.lifecycle,
        replaced_by: c.replaced_by ?? null,
        required_scope: c.required_scope ?? null,
        search: serializeSearch(c.search),
        watch: serializeWatch(c.watch),
        key_filters: serializeKeyFilters(c.input),
        link: readListFilters(c.input).link ?? null,
        visibility: c.visibility ?? null,
        side_effects: [...c.side_effects].sort(),
        surfaces: [...c.surfaces].sort(),
        confirmed_by: c.confirmed_by ?? null,
        surfaces_reason: c.surfaces_reason ?? null,
        audit_action: c.audit_action,
        audit: c.audit ?? null,
        audit_state: serializeAuditState(c.audit_state),
        data_class: c.data_class,
        resource_type: c.resource_type,
        // `CAP-29`: only where declared, so every snapshot taken before the field reads the same.
        ...(c.touches === undefined ? {} : { touches: [...c.touches].sort(byCodePoint) }),
        resource_id_path: c.resource_id_path ?? null,
        idempotency: c.idempotency ?? null,
        rest: c.rest ? { method: c.rest.method, path: c.rest.path, success: c.rest.success } : null,
        rate_limit: c.rate_limit,
        spend_cap: c.spend_cap ?? null,
        notifies: c.notifies === undefined ? null : [...notifiedKinds(c)].sort(byCodePoint),
        contact_kinds: c.contact_kinds === undefined ? null : [...contactKindNames(c)].sort(byCodePoint),
        max_batch: c.max_batch ?? null,
        batch_path: c.batch_path ?? null,
        invokes_destructive: c.invokes_destructive ?? null,
        concurrency: c.concurrency ?? null,
        failure_states: [...c.failure_states].sort((a, b) => byCodePoint(a.code, b.code)),
        reversal: c.reversal ?? null,
        file_kind: c.file_kind === undefined ? null : serializeFileKind(c.file_kind),
        presigned_link: c.presigned_link ?? null,
        // `SEC-29`: only where declared, so every snapshot taken before the field reads the same.
        ...(c.file_intake === undefined
          ? {}
          : {
              file_intake: c.file_intake,
            }),
        // Only where declared, so every snapshot taken before the field reads the same.
        ...(c.agent_reachable === false ? { agent_reachable: false as const } : {}),
        // `CAP-34`: only where declared, with the companions conformance holds it to.
        ...(c.money_movement === undefined ? {} : { money_movement: serializeMoneyMovement(c) }),
        // `CAP-35`: only where declared, the providers whose results reach the caller.
        ...(c.effect_results === undefined
          ? {}
          : { effect_results: Object.fromEntries(Object.entries(c.effect_results).sort(([a], [b]) => byCodePoint(a, b)).map(([provider, schema]) => [provider, z.toJSONSchema(schema, { io: "output" })])) }),
        // `CAP-14`: on a metric alone, so every other row reads as it did.
        ...serializeMetric(c),
        // `DATA-25`: on a learning write alone, so every snapshot without one reads the same.
        ...(c.side_effects.includes("learning") ? { derived: this.#serializeDerived(c.resource_type) } : {}),
        erases_derived: chainOf(this.derivedErasuresOf(c.name)),
        derived_erasure: this.#serializeDerivedErasure(c.name),
        // Only once a derived type is registered, so every snapshot without one reads the same.
        ...(derivedTypes.length === 0 ? {} : { derived_types: structuredClone(derivedTypes) }),
        // Only once an agent definition is registered, likewise.
        ...(agents.length === 0 ? {} : { agent_definitions: structuredClone(agents) }),
        input: z.toJSONSchema(c.input, { io: "input" }),
        output: z.toJSONSchema(c.output, { io: "output" }),
      }));
  }
}

/**
 * Whether `cap` is a write the pipeline holds to a search write (`CAP-20`,
 * `DATA-01`): it declares `write` or `destructive`, and the search of the
 * registry it is in names its resource type. Read at each invocation, since
 * an app defines its search after the writes of its domains. An app with no
 * search holds no capability.
 */
export function writesSearchable(cap: RegisteredCapability): boolean {
  if (!writes(cap)) return false;
  const home = homes.get(cap);
  return home !== undefined && (searchableIn(home)?.has(cap.resource_type) ?? false);
}

/**
 * `CAP-29`, `DATA-14`. Whether the registry this capability was registered in
 * defines a change read. An app that watches types wires `ports.changeMarks`,
 * and a write without it is refused rather than leaving no mark.
 */
export function watchesChanges(cap: RegisteredCapability): boolean {
  const home = homes.get(cap);
  return home !== undefined && watchesIn(home);
}

/**
 * `DATA-25`. The registry a learning capability was registered in, which
 * holds its derived type and the classes of its sources. Read at each
 * invocation, so a type registered after the capability still counts.
 */
export function homeOf(cap: RegisteredCapability): Registry | undefined {
  return homes.get(cap);
}

/**
 * `DATA-25`. The remover of a derived type, for the derived erasure alone
 * (`lineage.ts`). Not exported from `index.ts`.
 */
export function derivedRemoverOf(target: Registry, resourceType: string): DerivedRemover | undefined {
  return removerIn(target, resourceType);
}

/** One per process. */
export const registry = new Registry();

/**
 * `DATA-20a`. Registers a domain's `erase_derived` on `target`.
 * `defineEraseDerived()` alone calls it; not exported from `index.ts`.
 */
export function defineDerivedErasureCapability<I extends z.ZodType, O extends z.ZodType>(
  cap: Capability<I, O>,
  target: Registry,
  domain: string,
  transcripts: boolean,
): RegisteredCapability<I, O> {
  return registerDerivedErasure(target, cap as unknown as Capability, domain, transcripts) as unknown as RegisteredCapability<I, O>;
}

/**
 * `CAP-20`. Registers the app's search, on `target` or the process registry.
 * `defineSearch()` alone calls it, so no handler reaches a search descriptor
 * but the builder's; not exported from `index.ts`.
 */
export function defineSearchCapability<I extends z.ZodType, O extends z.ZodType>(
  cap: SearchCapability<I, O>,
  target: Registry = registry,
): RegisteredCapability<I, O> {
  return registerSearch(target, cap as unknown as SearchCapability) as unknown as RegisteredCapability<I, O>;
}

/**
 * `CAP-29`. Registers the app's change read, on `target` or the process
 * registry. `defineListChanges()` alone calls it, so no handler reaches a
 * watch descriptor but the builder's; not exported from `index.ts`.
 */
export function defineListChangesCapability<I extends z.ZodType, O extends z.ZodType>(
  cap: WatchCapability<I, O>,
  target: Registry = registry,
): RegisteredCapability<I, O> {
  return registerWatch(target, cap as unknown as WatchCapability) as unknown as RegisteredCapability<I, O>;
}

/**
 * Registers a capability a builder of this runtime assembled from an app's
 * declarations (`defineEmbeddingFill()`, `defineBriefing()`, `defineDrafts()`), on `target` or the process
 * registry. Not exported from `index.ts`: an app declares its own
 * capabilities in its capability files (`CAP-04`).
 */
export function defineBuilt<I extends z.ZodType, O extends z.ZodType>(
  cap: Capability<I, O>,
  target: Registry = registry,
): RegisteredCapability<I, O> {
  return target.define(cap);
}

/**
 * Registers the pack capability on `target`. `definePack()` alone calls it,
 * with the descriptor it builds from an app's playbooks; the app calls that
 * builder from its own `src/capabilities/<domain>/` (`CAP-04`). Not exported
 * from `index.ts`.
 */
export function definePackCapability<I extends z.ZodType, O extends z.ZodType>(
  cap: Capability<I, O>,
  target: Registry,
): RegisteredCapability<I, O> {
  return target.define(cap);
}

/** `CAP-01`, `CAP-04`. */
export function define<I extends z.ZodType, O extends z.ZodType>(
  cap: Capability<I, O>,
): RegisteredCapability<I, O> {
  return registry.define(cap);
}
