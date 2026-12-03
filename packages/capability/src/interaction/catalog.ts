/**
 * The interaction catalog (`DSN-30`, `MCP-34`): the components an interaction
 * surface may hold, and the one reader every A2UI message passes through on
 * the server, when it is composed, and in the browser, before it renders.
 *
 * The core ships a base catalog of A2UI's basic primitives and `StagedAct`.
 * An adopter adds its own components in its own repository with
 * `defineCatalogComponent` and merges them with `createCatalog`; no core
 * change is needed for a new card. The security boundary lives in this API,
 * so it holds for components the core never sees:
 *
 * - **Props are safe value types only** (`prop`). Text is plain text,
 *   rendered as a text node, and a list of lines or facts is one prop
 *   (`prop.lines`, `prop.pairs`), each bounded by the hard ceilings
 *   (`TEXT_CEILING`, `LIST_CEILING`, `ITEM_CEILING`). A link or image takes `prop.href()` or
 *   `prop.image()`, which admit a same-origin path or an `https` URL on a
 *   host the app's catalog lists, never a free string. There is no HTML,
 *   markdown, style or function-call type. A prop built any other way (a
 *   bare zod schema, a hand-made object) is refused when the component is
 *   defined, and so is a prop whose name says link or image but whose type
 *   is not one.
 * - **Actions are events, by name.** A component reports the built-ins or
 *   the app's own snake_case names its `prop.action` admits; the app's
 *   route decides what an app action does (`MCP-37`).
 * - **The catalog is closed at read.** An unknown component, an unknown
 *   prop, a value of the wrong type, a binding outside the answer, a missing
 *   child or a cycle refuses the whole surface with a code and a path. The
 *   server reads what it composes before it stores or sends it, and the
 *   renderer reads what it receives before it draws anything.
 *
 * Zod-free and browser-safe: `@yourfriendaaron/capability/interaction-catalog`
 * is what a renderer imports.
 */

/** The wire version every message carries (A2UI 1.0). */
export const A2UI_VERSION = "1.0";

/** The base catalog's id: what a surface over the core's components alone names. */
export const INTERACTION_CATALOG_ID = "actionspace:interactions/1";

/** The built-in actions: `submit` and `cancel` answer an interaction; `approve` and `deny` decide a staged act. */
export const ACTION_NAMES = ["submit", "cancel", "approve", "deny"] as const;
export type BuiltinActionName = (typeof ACTION_NAMES)[number];
/**
 * An app action's name: snake_case, 1 to 32 characters, not one of the four
 * built-ins. A component reports one only where its `prop.action` admits it,
 * and the app's own route decides what it does (`MCP-37`).
 */
export const APP_ACTION_PATTERN = /^[a-z][a-z0-9_]{0,31}$/;
/** A built-in action or an app-declared one. */
export type ActionName = string;

/** Whether `name` is one an app may declare: snake_case and not a built-in. */
export function isAppActionName(name: unknown): name is string {
  return typeof name === "string" && APP_ACTION_PATTERN.test(name) && !(ACTION_NAMES as readonly string[]).includes(name);
}

/** A surface id: a three-letter kind, `_`, and its record's id. */
export const SURFACE_ID_PATTERN = /^[a-z]{3}_[0-9A-Za-z]{8,64}$/;
/** A component id, unique within its surface; `root` is the tree's root. */
export const COMPONENT_ID_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
/** An answer field's key, the data model's one level under `/answer`. */
export const ANSWER_KEY_PATTERN = /^[a-z][a-z0-9_]{0,31}$/;
/** A surface-local option key; the stored record maps it to the record id it stands for. */
export const OPTION_KEY_PATTERN = /^option_[0-9]{1,3}$/;
/** A catalog id: a namespace, `:`, a name and a version. */
export const CATALOG_ID_PATTERN = /^[a-z][a-z0-9-]{0,63}:[a-z][a-z0-9-]{0,63}\/[0-9]{1,4}$/;
/** A component name. */
export const COMPONENT_NAME_PATTERN = /^[A-Z][A-Za-z0-9]{0,63}$/;

const BINDING = /^\/answer\/([a-z][a-z0-9_]{0,31})$/;
const ISO_DATE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/;
const HOST = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;

export const OPTIONS_MAX = 20;
export const CHILDREN_MAX = 30;
export const COMPONENTS_MAX = 100;
export const MESSAGES_MAX = 10;
export const TEXT_MAX = 2000;
export const URL_MAX = 2000;
/** The longest text a prop or an answer may declare: `TEXT_MAX` is the built-ins' bound, this the app's ceiling. */
export const TEXT_CEILING = 20_000;
/** The most items a `prop.lines` or `prop.pairs` prop, or an array answer value, may hold. */
export const LIST_CEILING = 1_000;
/** The longest item of a `prop.lines` or `prop.pairs` prop, of an array answer value, or any string or key inside a structured one. */
export const ITEM_CEILING = 1_000;
/** The deepest a structured answer value nests its lists and objects: a list of objects is 2. */
export const DEPTH_CEILING = 8;
/** The most characters a structured answer value (one holding an object or a list that is not all strings) serializes to. */
export const VALUE_CEILING = 200_000;
const PAIR_LABEL_MAX = 200;

/** Why a surface was refused: a fixed code and where in the messages. */
export interface SurfaceRefusal {
  code:
    | "not_messages"
    | "unknown_message"
    | "wrong_version"
    | "wrong_catalog"
    | "wrong_surface"
    | "unknown_component"
    | "unknown_prop"
    | "missing_prop"
    | "bad_value"
    | "duplicate_id"
    | "duplicate_binding"
    | "missing_child"
    | "cycle"
    | "no_root";
  path: string;
}

class Refused extends Error {
  constructor(readonly refusal: SurfaceRefusal) {
    super(`${refusal.code} at ${refusal.path}`);
  }
}
const refuse = (code: SurfaceRefusal["code"], path: string): never => {
  throw new Refused({ code, path });
};

/** A defect in a component or catalog definition: thrown when it is defined, never at a person. */
export class CatalogDefinitionError extends Error {
  override name = "CatalogDefinitionError";
}

/** An option as a surface carries it: the surface-local key and the app's label for the record. */
export interface SurfaceOption {
  readonly value: string;
  readonly label: string;
}

/** A button's action: an event the surface reports, never a function it calls. */
export interface SurfaceAction {
  readonly name: ActionName;
}

/** A fact as a `prop.pairs` prop carries it: a plain label and a plain value. */
export interface SurfacePair {
  readonly label: string;
  readonly value: string;
}

/** The value types a prop may take, and what each reads as. */
interface Kinds {
  text: string;
  enum: string;
  boolean: boolean;
  int: number;
  number: number;
  date: string;
  children: readonly string[];
  child: string;
  binding: string;
  options: readonly SurfaceOption[];
  lines: readonly string[];
  pairs: readonly SurfacePair[];
  action: SurfaceAction;
  href: string;
  image: string;
}
export type PropKind = keyof Kinds;

const BRAND: unique symbol = Symbol("actionspace.surface-prop");
/** Every prop type `prop` built: a copy, a spread or a hand-made object is not one of them. */
const ISSUED = new WeakSet<object>();
const issued = <T extends object>(type: T): T => {
  ISSUED.add(Object.freeze(type));
  return type;
};

interface ReadContext {
  hosts: ReadonlySet<string>;
}

/** One prop's safe value type. Built only by `prop`; anything else is refused when a component is defined. */
export interface SurfaceProp<T = unknown, Required extends boolean = boolean> {
  readonly [BRAND]: true;
  readonly kind: PropKind;
  readonly required: Required;
  /** For `enum`: the values it admits. */
  readonly values?: readonly string[];
  /** For `action`: the action names it admits. */
  readonly actions?: readonly ActionName[];
  /** @internal */
  readonly read: (value: unknown, path: string, context: ReadContext) => T;
  /** Phantom: the type the prop reads as. */
  readonly __type?: T;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function onlyKeys(value: Record<string, unknown>, keys: readonly string[], path: string): void {
  for (const key of Object.keys(value)) if (!keys.includes(key)) refuse("unknown_prop", `${path}.${key}`);
}

function plain(value: unknown, max: number, path: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > max || CONTROL.test(value)) return refuse("bad_value", path);
  return value;
}

function appUrl(value: unknown, path: string, context: ReadContext): string {
  if (typeof value !== "string" || value.length === 0 || value.length > URL_MAX || CONTROL.test(value) || /[\s\\]/.test(value)) {
    return refuse("bad_value", path);
  }
  // A same-origin path: one leading slash, never two (a scheme-relative URL leaves the origin).
  if (value.startsWith("/") && !value.startsWith("//")) return value;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return refuse("bad_value", path);
  }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.port !== "" || !context.hosts.has(url.hostname)) {
    return refuse("bad_value", path);
  }
  return value;
}

/** A definition's bound: a whole number from 1 to `ceiling`, else a defect in the app's catalog. */
function bounded(what: string, value: number, ceiling: number): void {
  if (!Number.isInteger(value) || value < 1 || value > ceiling) throw new CatalogDefinitionError(`${what} takes a bound from 1 to ${String(ceiling)}; ${String(value)} is not one.`);
}

function make<K extends PropKind>(kind: K, read: (value: unknown, path: string, context: ReadContext) => Kinds[K], extra: Partial<Pick<SurfaceProp, "values" | "actions">> = {}): SurfaceProp<Kinds[K], true> {
  return issued({ [BRAND]: true as const, kind, required: true as const, read, ...extra });
}

/**
 * The safe value types a component's props are built from: the only ones
 * there are. Each is required; wrap one in `prop.optional` to let it be left
 * out.
 */
export const prop = {
  /** Plain text of 1 to `max` characters (at most `TEXT_CEILING`), newlines and tabs allowed, rendered as a text node: never markup. */
  text: (max = 200) => make("text", (value, path) => plain(value, Math.min(max, TEXT_CEILING), path)),
  /** Up to `maxItems` (at most `LIST_CEILING`) plain-text lines, each 1 to `maxLength` (at most `ITEM_CEILING`) characters: one prop, not a component per line. */
  lines: (maxItems: number, maxLength: number = ITEM_CEILING) => {
    bounded("prop.lines", maxItems, LIST_CEILING);
    bounded("prop.lines", maxLength, ITEM_CEILING);
    return make("lines", (value, path) => {
      if (!Array.isArray(value) || value.length > maxItems) return refuse("bad_value", path);
      return value.map((line: unknown, index) => plain(line, maxLength, `${path}.${String(index)}`));
    });
  },
  /** Up to `maxItems` (at most `LIST_CEILING`) facts, each a plain `label` of at most 200 characters and a plain `value` of at most `ITEM_CEILING`. */
  pairs: (maxItems: number) => {
    bounded("prop.pairs", maxItems, LIST_CEILING);
    return make("pairs", (value, path) => {
      if (!Array.isArray(value) || value.length > maxItems) return refuse("bad_value", path);
      return value.map((pair: unknown, index): SurfacePair => {
        const at = `${path}.${String(index)}`;
        if (!isRecord(pair)) return refuse("bad_value", at);
        onlyKeys(pair, ["label", "value"], at);
        return { label: plain(pair["label"], PAIR_LABEL_MAX, `${at}.label`), value: plain(pair["value"], ITEM_CEILING, `${at}.value`) };
      });
    });
  },
  /** One of a fixed list of words. */
  enum: <const V extends string>(values: readonly V[]) =>
    make("enum", (value, path) => (typeof value === "string" && (values as readonly string[]).includes(value) ? value : refuse("bad_value", path)), { values }) as SurfaceProp<V, true>,
  boolean: () => make("boolean", (value, path) => (typeof value === "boolean" ? value : refuse("bad_value", path))),
  int: (min: number, max: number) =>
    make("int", (value, path) => (typeof value === "number" && Number.isInteger(value) && value >= min && value <= max ? value : refuse("bad_value", path))),
  number: () => make("number", (value, path) => (typeof value === "number" && Number.isFinite(value) ? value : refuse("bad_value", path))),
  /** A calendar date, YYYY-MM-DD. */
  date: () => make("date", (value, path) => (typeof value === "string" && ISO_DATE.test(value) ? value : refuse("bad_value", path))),
  /** Other components of this surface, by id, in order. */
  children: () =>
    make("children", (value, path) => {
      if (!Array.isArray(value) || value.length === 0 || value.length > CHILDREN_MAX) return refuse("bad_value", path);
      return value.map((child: unknown, index) => (typeof child === "string" && COMPONENT_ID_PATTERN.test(child) ? child : refuse("bad_value", `${path}.${String(index)}`)));
    }),
  /** One other component of this surface, by id. */
  child: () => make("child", (value, path) => (typeof value === "string" && COMPONENT_ID_PATTERN.test(value) ? value : refuse("bad_value", path))),
  /** Where the person's value goes: `{ "@path": "/answer/<key>" }`, read as the key. Nothing else in the model is reachable. */
  binding: () =>
    make("binding", (value, path) => {
      if (!isRecord(value)) return refuse("bad_value", path);
      onlyKeys(value, ["@path"], path);
      const match = typeof value["@path"] === "string" ? BINDING.exec(value["@path"]) : null;
      return match === null ? refuse("bad_value", `${path}.@path`) : match[1]!;
    }),
  /** Options among records: each a surface-local key and the app's label for the record. */
  options: () =>
    make("options", (value, path) => {
      if (!Array.isArray(value) || value.length === 0 || value.length > OPTIONS_MAX) return refuse("bad_value", path);
      const seen = new Set<string>();
      return value.map((option: unknown, index): SurfaceOption => {
        const at = `${path}.${String(index)}`;
        if (!isRecord(option)) return refuse("bad_value", at);
        onlyKeys(option, ["value", "label"], at);
        const key = option["value"];
        if (typeof key !== "string" || !OPTION_KEY_PATTERN.test(key) || seen.has(key)) return refuse("bad_value", `${at}.value`);
        seen.add(key);
        return { value: key, label: plain(option["label"], 300, `${at}.label`) };
      });
    }),
  /** An event the component reports: `{ event: { name } }`, one of `names`: built-ins, or app actions (`APP_ACTION_PATTERN`). */
  action: (names: readonly ActionName[] = ["submit", "cancel"]) => {
    if (!Array.isArray(names) || names.length === 0) throw new CatalogDefinitionError("prop.action admits at least one action name.");
    for (const name of names) {
      if (!(ACTION_NAMES as readonly string[]).includes(name) && !isAppActionName(name)) {
        throw new CatalogDefinitionError(`prop.action admits built-in actions and snake_case app action names of at most 32 characters; "${String(name)}" is neither.`);
      }
    }
    return make(
      "action",
      (value, path) => {
        if (!isRecord(value)) return refuse("bad_value", path);
        onlyKeys(value, ["event"], path);
        const event = value["event"];
        if (!isRecord(event)) return refuse("bad_value", `${path}.event`);
        onlyKeys(event, ["name"], `${path}.event`);
        const name = event["name"];
        return typeof name === "string" && names.includes(name) ? { name } : refuse("bad_value", `${path}.event.name`);
      },
      { actions: Object.freeze([...names]) },
    );
  },
  /** A link: a same-origin path, or an `https` URL on a host the catalog lists. Never a free string. */
  href: () => make("href", appUrl),
  /** An image: a same-origin path, or an `https` URL on a host the catalog lists. Never a free string. */
  image: () => make("image", appUrl),
  /** The same type, which may be left out. */
  optional: <T>(inner: SurfaceProp<T, true>): SurfaceProp<T, false> => issued({ ...inner, required: false as const }),
} as const;

/** The props a component's definition reads as. */
export type PropsOf<P extends Record<string, SurfaceProp>> = {
  readonly [K in keyof P as P[K] extends SurfaceProp<unknown, true> ? K : never]: P[K] extends SurfaceProp<infer T> ? T : never;
} & {
  readonly [K in keyof P as P[K] extends SurfaceProp<unknown, true> ? never : K]?: P[K] extends SurfaceProp<infer T> ? T : never;
};

/** A component a catalog may hold: its name and its props' safe types. */
export interface CatalogComponent<Name extends string = string, P extends Record<string, SurfaceProp> = Record<string, SurfaceProp>> {
  readonly name: Name;
  readonly props: Readonly<P>;
}

/** Prop names a component may not take: the surface's own, and React's escape hatches. */
const RESERVED = /^(id|component|key|ref|style|className|class|on[A-Z].*|dangerously.*|__.*)$/;
/** A prop name that says link or image: it takes `prop.href` or `prop.image`, never text. */
const URL_NAMED = /(^|[a-z])(href|src|url|uri|link|image|img|icon|avatar|logo|photo)$/i;

/**
 * A component for a catalog. Its props are safe value types from `prop`,
 * and nothing else: a bare zod schema, a hand-made object, a reserved name,
 * or a link or image name on a non-link type is refused here, when the
 * adopter's module loads.
 */
export function defineCatalogComponent<const Name extends string, const P extends Record<string, SurfaceProp>>(definition: {
  name: Name;
  props: P;
}): CatalogComponent<Name, P> {
  const { name, props } = definition;
  if (typeof name !== "string" || !COMPONENT_NAME_PATTERN.test(name)) {
    throw new CatalogDefinitionError(`A component name is PascalCase letters and digits; "${String(name)}" is not.`);
  }
  if (!isRecord(props)) throw new CatalogDefinitionError(`<${name}> names its props as an object of prop types.`);
  for (const [key, type] of Object.entries(props)) {
    if (RESERVED.test(key)) throw new CatalogDefinitionError(`<${name}> may not take a prop named "${key}".`);
    if (!/^[a-z][A-Za-z0-9]{0,63}$/.test(key)) throw new CatalogDefinitionError(`<${name}> prop "${key}" is not a camelCase name.`);
    if (!isRecord(type) || !ISSUED.has(type)) {
      throw new CatalogDefinitionError(`<${name}> prop "${key}" is not a safe value type: build it with prop.*, never a bare schema or string.`);
    }
    const kind = (type as unknown as SurfaceProp).kind;
    if (URL_NAMED.test(key) && kind !== "href" && kind !== "image") {
      throw new CatalogDefinitionError(`<${name}> prop "${key}" names a link or an image: it takes prop.href() or prop.image(), never ${kind}.`);
    }
  }
  return Object.freeze({ name, props: Object.freeze({ ...props }) });
}

/** One component of a read surface: its id, its name and its props, each read to its type. */
export interface SurfaceNode {
  readonly id: string;
  readonly component: string;
  readonly props: Readonly<Record<string, unknown>>;
}

/** What a surface's answer may hold, per bound key: the option keys it may take, or `null` for a free value. */
export type SurfaceAnswers = Readonly<Record<string, readonly string[] | null>>;

/**
 * A value the answer holds: what the catalog's inputs write, or any JSON an
 * app's own input writes, within the ceilings (`isAnswerValue`).
 */
export type AnswerValue = string | number | boolean | null | readonly AnswerValue[] | { readonly [key: string]: AnswerValue };

/** A surface the reader admitted. */
export interface Surface {
  readonly surfaceId: string;
  readonly catalogId: string;
  readonly nodes: ReadonlyMap<string, SurfaceNode>;
  readonly answer: Readonly<Record<string, AnswerValue>>;
  /** Every bound key and the option keys it may take. */
  readonly answers: SurfaceAnswers;
}

/** A component as a composer writes it: an id, a name and its props. */
export type SurfaceComponent = { readonly id: string; readonly component: string } & Readonly<Record<string, unknown>>;

/** The server's A2UI messages, as the composer writes them and the renderer takes them. */
export type A2uiServerMessage =
  | {
      version: typeof A2UI_VERSION;
      createSurface: { surfaceId: string; catalogId: string; components: SurfaceComponent[]; dataModel: { answer: Record<string, AnswerValue> } };
    }
  | { version: typeof A2UI_VERSION; updateComponents: { surfaceId: string; components: SurfaceComponent[] } }
  | { version: typeof A2UI_VERSION; deleteSurface: { surfaceId: string } };

/** A merged catalog: the reader for every surface over it. */
export interface Catalog {
  readonly id: string;
  readonly components: ReadonlyMap<string, CatalogComponent>;
  /** The hosts `prop.href` and `prop.image` admit beyond the app's own origin. */
  readonly hosts: ReadonlySet<string>;
  /** The surface the messages build, `null` once deleted, or the refusal that stops it. */
  read(messages: unknown): { surface: Surface | null } | { refusal: SurfaceRefusal };
}

function readAnswerModel(raw: unknown, path: string): Record<string, AnswerValue> {
  if (!isRecord(raw)) return refuse("bad_value", path);
  onlyKeys(raw, ["answer"], path);
  const answer = raw["answer"];
  if (!isRecord(answer)) return refuse("bad_value", `${path}.answer`);
  const out: Record<string, AnswerValue> = {};
  for (const [key, value] of Object.entries(answer)) {
    const at = `${path}.answer.${key}`;
    if (!ANSWER_KEY_PATTERN.test(key) || !isAnswerValue(value)) refuse("bad_value", at);
    out[key] = value as AnswerValue;
  }
  return out;
}

/** Why a value is no answer value: `not_a_value` where it is not JSON, `too_big` where it passes a ceiling. */
export interface AnswerValueRefusal {
  readonly code: "not_a_value" | "too_big";
  readonly message: string;
}

const NOT_A_VALUE: AnswerValueRefusal = { code: "not_a_value", message: "A JSON value: text, a number, yes or no, a list or an object." };
const tooBig = (message: string): AnswerValueRefusal => ({ code: "too_big", message });
const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
};

/**
 * Why `value` is not one an answer may hold, or `undefined` where it is
 * (`MCP-37`). A scalar is a finite number, a boolean, `null` or a string of
 * at most `TEXT_CEILING`; a list of strings is at most `LIST_CEILING` of at
 * most `ITEM_CEILING` each. Any other value is structured JSON: each list or
 * object at most `LIST_CEILING` items or keys, each string and key at most
 * `ITEM_CEILING`, nested at most `DEPTH_CEILING` deep, and at most
 * `VALUE_CEILING` characters serialized. The walk stops at the first ceiling.
 */
export function answerValueRefusal(value: unknown): AnswerValueRefusal | undefined {
  if (value === null || typeof value === "boolean") return undefined;
  if (typeof value === "number") return Number.isFinite(value) ? undefined : NOT_A_VALUE;
  if (typeof value === "string") return value.length <= TEXT_CEILING ? undefined : tooBig(`Text of at most ${String(TEXT_CEILING)} characters.`);
  if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
    if (value.length > LIST_CEILING) return tooBig(`A list of at most ${String(LIST_CEILING)} items.`);
    return value.some((item: string) => item.length > ITEM_CEILING) ? tooBig(`Each item of at most ${String(ITEM_CEILING)} characters.`) : undefined;
  }
  // `least` is a lower bound of the serialized length (escapes only add), so the walk stops once it passes the ceiling.
  let least = 0;
  const walk = (node: unknown, depth: number): AnswerValueRefusal | undefined => {
    if (least > VALUE_CEILING) return undefined;
    if (node === null || typeof node === "boolean" || typeof node === "number") {
      if (typeof node === "number" && !Number.isFinite(node)) return NOT_A_VALUE;
      least += String(node).length;
      return undefined;
    }
    if (typeof node === "string") {
      least += node.length + 2;
      return node.length <= ITEM_CEILING ? undefined : tooBig(`Text inside a structured value of at most ${String(ITEM_CEILING)} characters.`);
    }
    const list = Array.isArray(node);
    if (!list && !isPlainObject(node)) return NOT_A_VALUE;
    if (depth > DEPTH_CEILING) return tooBig(`A structured value nested at most ${String(DEPTH_CEILING)} deep.`);
    const entries = list ? (node as unknown[]).map((item) => [undefined, item] as const) : Object.entries(node as Record<string, unknown>);
    if (entries.length > LIST_CEILING) return tooBig(`A list or object of at most ${String(LIST_CEILING)} items.`);
    // The brackets, and a comma between each two items.
    least += 2 + Math.max(entries.length - 1, 0);
    for (const [key, item] of entries) {
      if (key !== undefined) {
        if (key.length > ITEM_CEILING) return tooBig(`A key of at most ${String(ITEM_CEILING)} characters.`);
        least += key.length + 3;
      }
      const refused = item === undefined ? NOT_A_VALUE : walk(item, depth + 1);
      if (refused !== undefined) return refused;
    }
    return undefined;
  };
  const refused = walk(value, 1);
  if (refused !== undefined) return refused;
  if (least > VALUE_CEILING || JSON.stringify(value).length > VALUE_CEILING) return tooBig(`A structured value of at most ${String(VALUE_CEILING)} characters serialized.`);
  return undefined;
}

/**
 * Whether `value` is one an answer may hold: JSON within the ceilings
 * (`answerValueRefusal`). The issued record's answer schema bounds each key
 * tighter.
 */
export function isAnswerValue(value: unknown): value is AnswerValue {
  return answerValueRefusal(value) === undefined;
}

/**
 * A catalog over `components`: the base ones and any the adopter defined.
 * `hosts` lists the hosts a link or image may name beyond the app's own
 * origin; it is the app's config, never the model's.
 */
export function createCatalog(options: { id: string; components: readonly CatalogComponent[]; hosts?: readonly string[] }): Catalog {
  if (!CATALOG_ID_PATTERN.test(options.id)) throw new CatalogDefinitionError(`A catalog id is "<namespace>:<name>/<version>"; "${options.id}" is not.`);
  const components = new Map<string, CatalogComponent>();
  for (const component of options.components) {
    if (components.has(component.name)) throw new CatalogDefinitionError(`The catalog names <${component.name}> twice.`);
    components.set(component.name, component);
  }
  const hosts = new Set<string>();
  for (const host of options.hosts ?? []) {
    if (!HOST.test(host)) throw new CatalogDefinitionError(`"${host}" is not a host name.`);
    hosts.add(host);
  }
  const context: ReadContext = { hosts };

  const readComponent = (raw: unknown, path: string): SurfaceNode => {
    if (!isRecord(raw)) return refuse("bad_value", path);
    const name = raw["component"];
    const definition = typeof name === "string" ? components.get(name) : undefined;
    if (definition === undefined) return refuse("unknown_component", `${path}.component`);
    const id = raw["id"];
    if (typeof id !== "string" || !COMPONENT_ID_PATTERN.test(id)) return refuse("bad_value", `${path}.id`);
    onlyKeys(raw, ["id", "component", ...Object.keys(definition.props)], path);
    const props: Record<string, unknown> = {};
    for (const [key, type] of Object.entries(definition.props)) {
      if (raw[key] === undefined) {
        if (type.required) refuse("missing_prop", `${path}.${key}`);
        continue;
      }
      props[key] = type.read(raw[key], `${path}.${key}`, context);
    }
    return Object.freeze({ id, component: definition.name, props: Object.freeze(props) });
  };

  const readComponents = (raw: unknown, path: string, into: Map<string, SurfaceNode>, replace: boolean): void => {
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > COMPONENTS_MAX) return refuse("bad_value", path);
    const seen = new Set<string>();
    raw.forEach((each: unknown, index) => {
      const node = readComponent(each, `${path}.${String(index)}`);
      if (seen.has(node.id) || (!replace && into.has(node.id))) refuse("duplicate_id", `${path}.${String(index)}.id`);
      seen.add(node.id);
      into.set(node.id, node);
    });
  };

  /** The tree from `root`: every child exists, nothing is reached twice, and each bound key is bound once. */
  const checkTree = (nodes: ReadonlyMap<string, SurfaceNode>): SurfaceAnswers => {
    if (!nodes.has("root")) refuse("no_root", "root");
    const answers: Record<string, readonly string[] | null> = {};
    const reached = new Set<string>();
    const walk = (id: string, path: string): void => {
      if (reached.has(id)) refuse("cycle", path);
      const node = nodes.get(id);
      if (node === undefined) return refuse("missing_child", path);
      reached.add(id);
      const props = components.get(node.component)!.props;
      let key: string | undefined;
      let options: readonly string[] | null = null;
      const next: string[] = [];
      for (const [name, type] of Object.entries(props)) {
        const value = node.props[name];
        if (value === undefined) continue;
        if (type.kind === "children") next.push(...(value as readonly string[]));
        if (type.kind === "child") next.push(value as string);
        if (type.kind === "binding") {
          if (key !== undefined) refuse("duplicate_binding", `${path}.${name}`);
          key = value as string;
        }
        if (type.kind === "options") options = (value as readonly SurfaceOption[]).map((option) => option.value);
      }
      if (key !== undefined) {
        if (Object.hasOwn(answers, key)) refuse("duplicate_binding", path);
        answers[key] = options;
      }
      for (const child of next) walk(child, `${path}/${child}`);
    };
    walk("root", "root");
    return Object.freeze(answers);
  };

  const read: Catalog["read"] = (messages) => {
    try {
      if (!Array.isArray(messages) || messages.length === 0 || messages.length > MESSAGES_MAX) return refuse("not_messages", "messages");
      let surface: { surfaceId: string; nodes: Map<string, SurfaceNode>; answer: Record<string, AnswerValue> } | null = null;
      messages.forEach((message: unknown, index) => {
        const path = `messages.${String(index)}`;
        if (!isRecord(message)) return refuse("unknown_message", path);
        if (message["version"] !== A2UI_VERSION) return refuse("wrong_version", `${path}.version`);
        const kinds = Object.keys(message).filter((key) => key !== "version");
        const kind = kinds[0];
        if (kinds.length !== 1 || (kind !== "createSurface" && kind !== "updateComponents" && kind !== "deleteSurface")) return refuse("unknown_message", path);
        const at = `${path}.${kind}`;
        const body = message[kind];
        if (!isRecord(body)) return refuse("bad_value", at);
        const id = body["surfaceId"];
        if (typeof id !== "string" || !SURFACE_ID_PATTERN.test(id)) return refuse("bad_value", `${at}.surfaceId`);
        if (kind === "createSurface") {
          onlyKeys(body, ["surfaceId", "catalogId", "components", "dataModel"], at);
          if (surface !== null) return refuse("wrong_surface", `${at}.surfaceId`);
          if (body["catalogId"] !== options.id) return refuse("wrong_catalog", `${at}.catalogId`);
          const nodes = new Map<string, SurfaceNode>();
          readComponents(body["components"], `${at}.components`, nodes, false);
          surface = { surfaceId: id, nodes, answer: readAnswerModel(body["dataModel"], `${at}.dataModel`) };
          return;
        }
        if (surface === null || surface.surfaceId !== id) return refuse("wrong_surface", `${at}.surfaceId`);
        if (kind === "updateComponents") {
          onlyKeys(body, ["surfaceId", "components"], at);
          readComponents(body["components"], `${at}.components`, surface.nodes, true);
          return;
        }
        onlyKeys(body, ["surfaceId"], at);
        surface = null;
      });
      if (surface === null) return { surface: null };
      const built = surface as { surfaceId: string; nodes: Map<string, SurfaceNode>; answer: Record<string, AnswerValue> };
      const answers = checkTree(built.nodes);
      for (const key of Object.keys(built.answer)) if (!Object.hasOwn(answers, key)) refuse("bad_value", `dataModel.answer.${key}`);
      return { surface: Object.freeze({ surfaceId: built.surfaceId, catalogId: options.id, nodes: built.nodes, answer: Object.freeze(built.answer), answers }) };
    } catch (error) {
      if (error instanceof Refused) return { refusal: error.refusal };
      throw error;
    }
  };

  return Object.freeze({ id: options.id, components, hosts, read });
}

const LABEL = 200;

/** The base catalog's components: A2UI's basic primitives mapped to Carbon, and `StagedAct` over `ApprovalCard`. */
export const BASE_COMPONENTS = [
  defineCatalogComponent({ name: "Text", props: { text: prop.text(TEXT_MAX), variant: prop.optional(prop.enum(["body", "helper"])) } }),
  defineCatalogComponent({ name: "Heading", props: { text: prop.text(LABEL) } }),
  defineCatalogComponent({ name: "Card", props: { children: prop.children() } }),
  defineCatalogComponent({ name: "Row", props: { children: prop.children() } }),
  defineCatalogComponent({ name: "Column", props: { children: prop.children() } }),
  defineCatalogComponent({ name: "Choice", props: { label: prop.text(LABEL), options: prop.options(), multiple: prop.boolean(), value: prop.binding() } }),
  defineCatalogComponent({
    name: "DatePicker",
    props: { label: prop.text(LABEL), mode: prop.enum(["single", "range"]), min: prop.optional(prop.date()), max: prop.optional(prop.date()), value: prop.binding() },
  }),
  defineCatalogComponent({ name: "TextField", props: { label: prop.text(LABEL), value: prop.binding(), maxLength: prop.int(1, TEXT_CEILING), required: prop.boolean() } }),
  defineCatalogComponent({
    name: "NumberField",
    props: { label: prop.text(LABEL), value: prop.binding(), min: prop.optional(prop.number()), max: prop.optional(prop.number()), required: prop.boolean() },
  }),
  defineCatalogComponent({ name: "Select", props: { label: prop.text(LABEL), options: prop.options(), value: prop.binding(), required: prop.boolean() } }),
  defineCatalogComponent({ name: "Toggle", props: { label: prop.text(LABEL), value: prop.binding() } }),
  defineCatalogComponent({ name: "Button", props: { label: prop.text(80), kind: prop.enum(["primary", "secondary", "ghost"]), action: prop.action() } }),
  defineCatalogComponent({
    name: "StagedAct",
    props: {
      title: prop.text(LABEL),
      consequence: prop.text(500),
      approveLabel: prop.text(80),
      denyLabel: prop.text(80),
      irreversible: prop.boolean(),
      state: prop.enum(["pending", "working", "approved", "denied", "failed", "superseded"]),
      outcome: prop.optional(prop.text(500)),
      /** The preview: a component of this surface (a `Column` of `Text` lines), never markup. */
      preview: prop.optional(prop.child()),
      /** The act's editable fields and their apply button: a component of this surface (`MCP-36`). */
      fields: prop.optional(prop.child()),
    },
  }),
  defineCatalogComponent({ name: "Notice", props: { kind: prop.enum(["info", "success", "warning", "error"]), title: prop.text(LABEL), subtitle: prop.optional(prop.text(500)) } }),
] as const;

export type BaseComponentName = (typeof BASE_COMPONENTS)[number]["name"];

/** The base catalog alone: what a surface over the core's components reads against. */
export const BASE_CATALOG: Catalog = createCatalog({ id: INTERACTION_CATALOG_ID, components: BASE_COMPONENTS });
