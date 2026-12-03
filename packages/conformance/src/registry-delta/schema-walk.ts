/**
 * The one walk over two serialized JSON Schemas: every keyword that moved
 * between them, each with its direction, at every depth of `properties`,
 * `items`, `additionalProperties` and `propertyNames`, a local `$ref` followed
 * on both sides first. The loosening classifier reads the moves that accept
 * more (`diffSchemas`, `CAP-06`), the breaking classifier the ones that accept
 * less (`API-15`); neither walks a schema itself.
 *
 * A move's direction:
 * - `loosened`: the schema accepts what it refused (a floor dropped, an enum
 *   gained a value, a required field may be omitted, a constraint is gone).
 * - `tightened`: it refuses what it accepted (a ceiling fell, an enum lost a
 *   value, a field is required, a constraint appeared), or a property is gone.
 * - `moved`: a constraint (`CONSTRAINTS`) took another value, and nothing here
 *   can rank the two.
 * - `uncompared`: a composition keyword (`UNCOMPARED_KEYWORDS`) or a tuple of
 *   `items` changed, or a `$ref` that does not resolve differs: one meaning
 *   has many spellings, so the move is not ranked.
 *
 * A type or an enum that both gained and lost is two moves, one each way.
 *
 * Out of reach: what a pattern accepts, a property added (growth, stripped on
 * input), a constraint that moved to another position (the walk is by
 * position), a `$ref` outside the document.
 */

/** One step from a schema into a subschema. */
export type SchemaStep = { property: string } | "items" | "additionalProperties" | "propertyNames";

export type SchemaMoveDirection = "loosened" | "tightened" | "moved" | "uncompared";

export interface SchemaMove {
  direction: SchemaMoveDirection;
  /** Where the schema that moved sits under the root. */
  at: readonly SchemaStep[];
  /** The keyword that moved; `schema` where the whole subschema went or accepts anything, `properties` where one property went. */
  keyword: string;
  /** The property a `required` or `properties` move names. */
  field?: string;
  from: unknown;
  to: unknown;
  /** One sentence, without the place. */
  detail: string;
}

const MINIMUMS = ["minLength", "minItems", "minimum", "exclusiveMinimum", "minProperties"] as const;

const MAXIMUMS = ["maxLength", "maxItems", "maximum", "exclusiveMaximum", "maxProperties"] as const;

/** Removal loosens, an addition tightens; any other change is unrankable. */
const CONSTRAINTS = ["pattern", "format", "const", "multipleOf"] as const;

/** Composition keywords: a change to one is reported, never ranked. */
export const UNCOMPARED_KEYWORDS = [
  "anyOf",
  "oneOf",
  "allOf",
  "not",
  "if",
  "then",
  "else",
  "patternProperties",
  "dependentRequired",
  "dependentSchemas",
  "prefixItems",
  "contains",
  "unevaluatedProperties",
  "unevaluatedItems",
] as const;

/** The subschema keywords walked into, each a schema of its own. */
const SUBSCHEMAS = ["items", "additionalProperties", "propertyNames"] as const;

/** Past this many nested schemas or `$ref` hops the walk stops: a recursive definition. */
const MAX_DEPTH = 32;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringsIn(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Every move from `previous` to `current`, in walk order. */
export function walkSchemas(previous: unknown, current: unknown): SchemaMove[] {
  const out: SchemaMove[] = [];
  walk({ previous, current, previousRoot: previous, currentRoot: current, at: [], depth: 0, out });
  return out;
}

interface Walk {
  previous: unknown;
  current: unknown;
  previousRoot: unknown;
  currentRoot: unknown;
  at: readonly SchemaStep[];
  depth: number;
  out: SchemaMove[];
}

function walk(state: Walk): void {
  const { at, depth, out } = state;
  if (depth > MAX_DEPTH) return;
  const add = (move: Omit<SchemaMove, "at">): void => {
    out.push({ ...move, at });
  };
  // A boolean schema accepts everything (`true`) or nothing (`false`): any other schema in its place refuses some of what `true` took, or admits some of what `false` refused.
  if (state.previous === true && state.current !== true && state.current !== undefined) {
    add({ direction: "tightened", keyword: "schema", from: true, to: state.current ?? null, detail: "the schema at this position accepted anything and now refuses some values." });
    return;
  }
  if (state.previous === false && state.current !== false && state.current !== undefined) {
    add({ direction: "loosened", keyword: "schema", from: false, to: state.current ?? null, detail: "the schema at this position refused every value and now admits some." });
    return;
  }
  if (!isObject(state.previous)) return;
  if (!isObject(state.current)) {
    add(
      state.current === true
        ? { direction: "loosened", keyword: "schema", from: state.previous, to: true, detail: "the schema at this position accepts anything." }
        : { direction: "tightened", keyword: "schema", from: state.previous, to: state.current ?? null, detail: "the schema at this position is gone." },
    );
    return;
  }

  const previous = deref(state.previous, state.previousRoot);
  const current = deref(state.current, state.currentRoot);
  // A reference that does not resolve leaves its target unread; a difference beside it is not ranked.
  if (typeof previous["$ref"] === "string" || typeof current["$ref"] === "string") {
    if (!sameJson(state.previous, state.current)) {
      add({ direction: "uncompared", keyword: "$ref", from: state.previous["$ref"] ?? null, to: state.current["$ref"] ?? null, detail: "the schema here is referenced differently, and its target is not read." });
    }
    return;
  }

  compareRequired(previous, current, add);
  compareGates(previous, current, add);
  compareType(previous, current, add);
  compareEnum(previous, current, add);
  compareBounds(previous, current, add);
  compareConstraints(previous, current, add);
  for (const keyword of UNCOMPARED_KEYWORDS) {
    if (sameJson(previous[keyword], current[keyword])) continue;
    add({ direction: "uncompared", keyword, from: previous[keyword] ?? null, to: current[keyword] ?? null, detail: `the ${keyword} moved in a way this walk cannot rank.` });
  }

  const into = (from: unknown, to: unknown, step: SchemaStep): void => {
    walk({ ...state, previous: from, current: to, at: [...at, step], depth: depth + 1 });
  };
  const previousProperties = isObject(previous["properties"]) ? previous["properties"] : {};
  const currentProperties = isObject(current["properties"]) ? current["properties"] : {};
  for (const [field, schema] of Object.entries(previousProperties)) {
    if (field in currentProperties) into(schema, currentProperties[field], { property: field });
    else add({ direction: "tightened", keyword: "properties", field, from: schema, to: null, detail: `the property ${field} is gone.` });
  }

  for (const keyword of SUBSCHEMAS) {
    const from = previous[keyword];
    const to = current[keyword];
    if (sameJson(from, to)) continue;
    // `additionalProperties: false` is a gate (`compareGates`), not a schema.
    if (keyword === "additionalProperties" && (from === false || to === false)) continue;
    if (Array.isArray(from) || Array.isArray(to)) {
      add({ direction: "uncompared", keyword, from: from ?? null, to: to ?? null, detail: `the tuple of ${keyword} moved.` });
    } else if (from === false && (to === undefined || to === true || isObject(to))) {
      add({ direction: "loosened", keyword, from: false, to: to ?? null, detail: to === undefined || to === true ? `the ${keyword} constraint is gone.` : `the ${keyword} that refused every value now admits some.` });
    } else if (to === false && (from === undefined || from === true)) {
      add({ direction: "tightened", keyword, from: from ?? null, to: false, detail: `the ${keyword} now refuses every value.` });
    } else if (isObject(from) && (to === undefined || to === true)) {
      add({ direction: "loosened", keyword, from, to: to ?? null, detail: `the ${keyword} constraint is gone.` });
    } else if (isObject(to) && (from === undefined || from === true)) {
      add({ direction: "tightened", keyword, from: from ?? null, to, detail: `the ${keyword} are held to a schema now.` });
    } else {
      into(from, to, keyword);
    }
  }
}

type Add = (move: Omit<SchemaMove, "at">) => void;

function compareRequired(previous: Record<string, unknown>, current: Record<string, unknown>, add: Add): void {
  const before = stringsIn(previous["required"]);
  const after = stringsIn(current["required"]);
  const dropped = before.filter((name) => !after.includes(name));
  if (dropped.length > 0) {
    add({ direction: "loosened", keyword: "required", from: before, to: after, detail: `${dropped.join(", ")} may now be omitted.` });
  }
  const properties = (schema: Record<string, unknown>): Record<string, unknown> => (isObject(schema["properties"]) ? schema["properties"] : {});
  for (const field of after.filter((name) => !before.includes(name))) {
    add({
      direction: "tightened",
      keyword: "required",
      field,
      from: properties(previous)[field] ?? null,
      to: properties(current)[field] ?? null,
      detail: `the field ${field} is now required.`,
    });
  }
}

function compareGates(previous: Record<string, unknown>, current: Record<string, unknown>, add: Add): void {
  const from = previous["additionalProperties"];
  const to = current["additionalProperties"];
  if (from === false && to !== false) {
    add({ direction: "loosened", keyword: "additionalProperties", from: false, to: to ?? null, detail: "unknown properties are no longer refused." });
  } else if (to === false && from !== false) {
    add({ direction: "tightened", keyword: "additionalProperties", from: from ?? null, to: false, detail: "undeclared properties are refused now." });
  }
  if (previous["uniqueItems"] === true && current["uniqueItems"] !== true) {
    add({ direction: "loosened", keyword: "uniqueItems", from: true, to: current["uniqueItems"] ?? null, detail: "duplicate items are no longer refused." });
  } else if (current["uniqueItems"] === true && previous["uniqueItems"] !== true) {
    add({ direction: "tightened", keyword: "uniqueItems", from: previous["uniqueItems"] ?? null, to: true, detail: "repeated items are refused now." });
  }
}

function compareType(previous: Record<string, unknown>, current: Record<string, unknown>, add: Add): void {
  const from = previous["type"];
  const to = current["type"];
  if (sameJson(from, to)) return;
  if (to === undefined) {
    add({ direction: "loosened", keyword: "type", from, to: null, detail: "the value is no longer constrained to a type." });
    return;
  }
  if (from === undefined) {
    add({ direction: "tightened", keyword: "type", from: null, to, detail: "the value is limited to a type now." });
    return;
  }
  const before = Array.isArray(from) ? from : [from];
  const after = Array.isArray(to) ? to : [to];
  const gained = after.filter((type) => !before.includes(type));
  const lost = before.filter((type) => !after.includes(type));
  if (gained.length > 0) add({ direction: "loosened", keyword: "type", from, to, detail: `the value now accepts ${gained.map((type) => JSON.stringify(type)).join(", ")}.` });
  if (lost.length > 0) add({ direction: "tightened", keyword: "type", from, to, detail: `the value no longer accepts ${lost.map((type) => JSON.stringify(type)).join(", ")}.` });
}

function compareEnum(previous: Record<string, unknown>, current: Record<string, unknown>, add: Add): void {
  const from = Array.isArray(previous["enum"]) ? previous["enum"] : undefined;
  const to = Array.isArray(current["enum"]) ? current["enum"] : undefined;
  if (sameJson(from, to)) return;
  if (to === undefined) {
    if (from !== undefined) add({ direction: "loosened", keyword: "enum", from, to: null, detail: "the value is no longer restricted to a fixed set." });
    return;
  }
  if (from === undefined) {
    add({ direction: "tightened", keyword: "enum", from: null, to, detail: "the value is limited to a set of values now." });
    return;
  }
  const rendered = (list: unknown[]): Set<string> => new Set(list.map((entry) => JSON.stringify(entry)));
  const gained = to.filter((entry) => !rendered(from).has(JSON.stringify(entry)));
  const lost = from.filter((entry) => !rendered(to).has(JSON.stringify(entry)));
  const named = (list: unknown[]): string => list.map((entry) => JSON.stringify(entry)).join(", ");
  if (gained.length > 0) add({ direction: "loosened", keyword: "enum", from, to, detail: `the set gained ${named(gained)}.` });
  if (lost.length > 0) add({ direction: "tightened", keyword: "enum", from, to, detail: `the set lost ${named(lost)}.` });
}

function compareBounds(previous: Record<string, unknown>, current: Record<string, unknown>, add: Add): void {
  for (const [keywords, floor] of [
    [MINIMUMS, true],
    [MAXIMUMS, false],
  ] as const) {
    const name = floor ? "floor" : "ceiling";
    for (const keyword of keywords) {
      const from = typeof previous[keyword] === "number" ? (previous[keyword] as number) : undefined;
      const to = typeof current[keyword] === "number" ? (current[keyword] as number) : undefined;
      if (from === to) continue;
      if (to === undefined) {
        add({ direction: "loosened", keyword, from: from ?? null, to: null, detail: `the ${keyword} ${name} is gone.` });
      } else if (from === undefined) {
        add({ direction: "tightened", keyword, from: null, to, detail: `a ${keyword} ${name} of ${String(to)} is set.` });
      } else {
        const loosens = floor ? to < from : to > from;
        add({ direction: loosens ? "loosened" : "tightened", keyword, from, to, detail: `the ${keyword} ${name} moved from ${String(from)} to ${String(to)}.` });
      }
    }
  }
}

function compareConstraints(previous: Record<string, unknown>, current: Record<string, unknown>, add: Add): void {
  for (const keyword of CONSTRAINTS) {
    const from = previous[keyword];
    const to = current[keyword];
    if (sameJson(from, to)) continue;
    if (to === undefined) add({ direction: "loosened", keyword, from, to: null, detail: `the ${keyword} constraint is gone.` });
    else if (from === undefined) add({ direction: "tightened", keyword, from: null, to, detail: `a ${keyword} constraint of ${JSON.stringify(to)} is set.` });
    else add({ direction: "moved", keyword, from, to, detail: `the ${keyword} constraint takes a different value, and nothing here can rank the two.` });
  }
}

/** A local `$ref`, followed to its target, so a definition that moved is felt where it is referenced; itself where it does not resolve. */
function deref(schema: Record<string, unknown>, root: unknown): Record<string, unknown> {
  let current = schema;
  for (let hops = 0; hops < MAX_DEPTH; hops += 1) {
    const ref = current["$ref"];
    if (typeof ref !== "string") return current;
    if (ref === "#") {
      if (!isObject(root)) return current;
      current = root;
      continue;
    }
    if (!ref.startsWith("#/")) return current;
    let target: unknown = root;
    for (const raw of ref.slice(2).split("/")) {
      const segment = raw.replace(/~1/g, "/").replace(/~0/g, "~");
      if (!isObject(target) || !(segment in target)) return current;
      target = target[segment];
    }
    if (!isObject(target)) return current;
    current = target;
  }
  return current;
}

/** The loosening classifier's reading of a move: its kind, or none for a move that accepts no more. */
export type SchemaChangeKind = "validation_loosened" | "validation_changed";

export interface SchemaChange {
  kind: SchemaChangeKind;
  /** `input#/properties/name/maxLength` */
  path: string;
  /** So a marker binds to the constraint, not the file. */
  keyword: string;
  from: unknown;
  to: unknown;
  detail: string;
}

/** A JSON Pointer to where a move sits, under `side#`. */
export function pointerOf(side: string, move: SchemaMove): string {
  const steps = move.at.map((step) => (typeof step === "string" ? `/${step}` : `/properties/${step.property}`)).join("");
  return `${side}#${steps}${move.keyword === "schema" ? "" : `/${move.keyword}`}`;
}

/**
 * The moves that accept more (`CAP-06`, `CAP-14`): each loosening, and each
 * constraint that took another value, under a pointer prefixed by `side`.
 */
export function diffSchemas(previous: unknown, current: unknown, side: string): SchemaChange[] {
  return walkSchemas(previous, current).flatMap((move): SchemaChange[] => {
    if (move.direction !== "loosened" && move.direction !== "moved") return [];
    return [
      {
        kind: move.direction === "loosened" ? "validation_loosened" : "validation_changed",
        path: pointerOf(side, move),
        keyword: move.keyword,
        from: move.from ?? null,
        to: move.to ?? null,
        detail: move.detail,
      },
    ];
  });
}
