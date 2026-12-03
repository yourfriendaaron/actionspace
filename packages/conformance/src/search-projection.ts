/**
 * Holds every write on a searchable resource type to the search write its
 * record owes (`DATA-01`), made on the handler's own unit and awaited, so the
 * entry and its shared keys commit or roll back with the record and a write
 * whose `project` fails rolls back with it (`DATA-14`).
 *
 * In scope: a snapshot row (`CAP-14`) whose `side_effects` hold `write` or
 * `destructive` and whose `resource_type` is one the app's search names. A
 * read is not, and neither is a write on a type search does not name.
 *
 * Read from source, one `define` block at a time, along the calls its
 * handler makes. A **search write** is a call of `project`, `markDeleted` or
 * `remove` (a member of any receiver, or a name destructured from one) whose
 * first argument is a unit: an object literal carrying `handle`, or a name
 * bound to one. From the handler the walk follows a call only where it can
 * name the function called and the call is itself awaited or returned: a
 * function or constant of that name in an enclosing scope or the module, a
 * relative import, the named member of an object literal, the named method
 * of a class the call constructs, a member of the object a called function
 * returns, and the callback of a `.map()` handed straight to an awaited
 * `Promise.all`. Arguments are carried into the function called, so a helper
 * handed `ctx.db` may name its parameter anything.
 *
 * A search write counts when both hold:
 * - **awaited**: the call is the operand of `await`, is returned, is the
 *   body of an arrow function, or is an element of an awaited or returned
 *   `Promise.all([...])`; and no `try` around it has a `catch` that ends
 *   without a `throw`.
 * - **on the handler's unit**: its handle is `<context>.db`, where the
 *   context is the handler's second parameter under whatever name, or a name
 *   bound to that: a constant, a destructured `db`, a parameter it was passed
 *   as, with or without a type assertion.
 *
 * A **declaration** is a call of `searchWriteNotOwed` on the handler's
 * context, read along the same calls: the run says it owes no search write,
 * and the pipeline, which refuses a run that made none and declared none
 * (`CAP-20`), records the reason on the audit row. A handler that reaches a
 * declaration and no search write is not held, and the verdict lists it with
 * its reason as it lists a `notOwed` entry.
 *
 * Catches:
 * - a `write` that reaches no search write, and a `destructive` capability
 *   that reaches neither `markDeleted` nor `remove`: `project` writes the
 *   entry a delete owes the removal of.
 * - every search write on the path that is not awaited: a bare statement,
 *   `void`, a chained `.catch()` or `.then()`, a call inside a callback
 *   nothing awaits (`setTimeout`, `forEach`), one inside a `try` whose
 *   `catch` swallows it.
 * - every search write on the path, `project` in a `destructive` capability
 *   included, whose handle is not the handler's unit: `pool`, `other.db`,
 *   `this.db`, a name bound to anything else, a name bound twice or
 *   reassigned.
 * - two `define` blocks of one name; a row in scope with no `define` block;
 *   a `define` block whose name does not resolve.
 * - a `notOwed` entry with no reason, one naming no write on a searchable
 *   resource type, and one naming a capability whose search write or whose
 *   declaration is read.
 * - a declaration with no reason.
 * - a capability whose record is written by another it composes through
 *   `ctx.invoke`, and which declares nothing: the composed capability
 *   answers for its own record only, in this walk and in the pipeline.
 *
 * Fails though the write is made (make the call where the walk reads it, or
 * list the capability in `notOwed` with the reason):
 * - a search write in a function the walk cannot name: one imported by
 *   package name or path alias, a default import, a function passed as an
 *   argument or stored on an object after it was built, a method of a class
 *   instance held in a variable the handler did not construct.
 * - a search write inside a callback handed to anything but a `.map()` under
 *   an awaited `Promise.all`, or inside a function-valued member of an
 *   object literal passed as an argument.
 * - a unit a class instance holds (`this.ctx.db`), a unit read through two
 *   members (`ctx.unit.db`), and a unit carried in an array, a spread or a
 *   returned value.
 * - a search write awaited by other means: assigned to a variable awaited
 *   later, `Promise.allSettled`, `.then()` returned.
 *
 * Cannot see (the read is lexical, and reads no value):
 * - whether the call runs: one behind a branch, in a loop over nothing or
 *   after an early return passes.
 * - which record is written: an entry of another resource type, of another
 *   row, or built before the write it should follow passes.
 * - whether the write survives: one inside a savepoint the handler rolls
 *   back passes here and in the pipeline.
 * - a receiver that is no projection port but has a member of that name
 *   taking `{ handle }`.
 * - whether the handler's context parameter is the pipeline's: a handler
 *   wrapped by a function that hands it another context passes.
 * - a `catch` that ends in a `throw` reached only on some paths, or that
 *   throws another error after the unit has been used again.
 * - a capability that writes a searchable record while its row declares a
 *   resource type search does not name: the row is out of scope and is never
 *   read.
 * - whether a `notOwed` reason or a declaration's is true, and whether a
 *   capability listed in `notOwed` makes the search write the pipeline holds
 *   it to.
 * - a declaration made through a name taken off the context
 *   (`const { searchWriteNotOwed } = ctx`): it is not read, and the
 *   capability fails as one that declares nothing.
 * - a table write outside a capability: a script, a migration, a job that
 *   invokes none.
 * - whether a `destructive` capability that reaches `markDeleted` leaves
 *   erased text in the table (`DATA-20`).
 *
 * It parses with `typescript`, a peer dependency of the pack, and has its
 * own entry point besides the main one.
 */

import ts from "typescript";
import { registryEntries } from "./attestations.js";
import type { Check } from "./check.js";
import { cite } from "./cite.js";
import { searchableResourceTypes } from "./search-declarations.js";
import { moduleGraph } from "./module-graph.js";
import type { ModuleGraph } from "./module-graph.js";
import type { SourceReachOptions } from "./source-reach.js";

/** The projection port's writes: the entry and its keys, a soft delete, a hard delete. */
export const SEARCH_WRITES = ["project", "markDeleted", "remove"] as const;

/** The two a delete is held to. */
export const SEARCH_REMOVALS = ["markDeleted", "remove"] as const;

/** The context's call by which a run declares it owes no search write (`InvocationContext.searchWriteNotOwed`). */
export const SEARCH_WRITE_NOT_OWED = "searchWriteNotOwed";

/** A capability the check does not hold to a search write of its own, and why. */
export interface SearchWriteNotOwed {
  capability: string;
  reason: string;
}

export interface SearchProjectionInput {
  /** Path to source, relative to the app's `src` (`readSourceTree`). */
  files: SourceReachOptions["files"];
  /** The committed registry snapshot, as text or parsed. */
  snapshot: string | unknown;
  /** As `checkSourceReach` takes it: the capabilities a `define` block with a computed name declares. */
  factories?: SourceReachOptions["factories"];
  /**
   * The writes on a searchable resource type whose search write is made
   * where the walk cannot read it: a helper imported by package name. A run
   * that makes none declares it in its handler instead. An entry is refused
   * with no reason, where it names no such write, and where the walk does
   * read a search write or a declaration.
   */
  notOwed?: readonly SearchWriteNotOwed[];
  /** `moduleGraph(files)`, where the caller built it for another check too; built here when absent. */
  graph?: ModuleGraph;
}

export type SearchProjectionFindingKind =
  | "not_a_registry"
  | "no_search_write"
  | "no_removal"
  | "not_awaited"
  | "another_unit"
  | "no_define_block"
  | "defined_twice"
  | "unresolved_name"
  | "exemption_refused";

export interface SearchProjectionFinding {
  capability: string;
  kind: SearchProjectionFindingKind;
  /** `DATA-01`, and `DATA-14` where the finding is about a write's search write. */
  rules: string[];
  message: string;
}

export interface SearchProjectionVerdict {
  ok: boolean;
  /** The capabilities held: every write on a searchable resource type, sorted. */
  capabilities: string[];
  /** The `notOwed` entries that stood and the declarations read in a handler, for a reviewer to read. */
  exempt: SearchWriteNotOwed[];
  findings: SearchProjectionFinding[];
  report: string;
}

type Fn = ts.FunctionLikeDeclaration;

/** What a name or an expression stands for, as far as this check reads it. */
type Kind =
  | { k: "none" }
  | { k: "ctx" }
  | { k: "unit" }
  /** `{ handle: … }`: `ok` where the handle is the handler's unit. */
  | { k: "unitObj"; ok: boolean; handle: string }
  | { k: "fn"; node: Fn; env: Env }
  | { k: "obj"; node: ts.ObjectLiteralExpression; env: Env }
  | { k: "cls"; node: ts.ClassLikeDeclaration; env: Env }
  | { k: "inst"; node: ts.ClassLikeDeclaration; env: Env }
  /** A search write destructured from its port. */
  | { k: "member"; member: string }
  | { k: "ns"; file: string };

const NONE: Kind = { k: "none" };

class Env {
  private readonly own = new Map<string, Kind | (() => Kind)>();
  private readonly resolving = new Set<string>();
  constructor(private readonly parent?: Env) {}

  has(name: string): boolean {
    return this.own.has(name);
  }

  set(name: string, kind: Kind | (() => Kind)): void {
    this.own.set(name, kind);
  }

  lookup(name: string): Kind {
    const found = this.own.get(name);
    if (found === undefined) return this.own.has(name) ? NONE : (this.parent?.lookup(name) ?? NONE);
    if (typeof found !== "function") return found;
    // A constant that names itself resolves to nothing.
    if (this.resolving.has(name)) return NONE;
    this.resolving.add(name);
    const kind = found();
    this.resolving.delete(name);
    this.own.set(name, kind);
    return kind;
  }
}

interface Module {
  file: string;
  source: ts.SourceFile;
  env: Env;
}

interface SearchWrite {
  member: string;
  /** `<file>:<line>`. */
  at: string;
  handle: string;
  onUnit: boolean;
  /** `undefined` where the call is awaited; else why its failure does not reach the handler's caller. */
  loose: string | undefined;
}

function strip(node: ts.Expression): ts.Expression {
  let at = node;
  while (
    ts.isParenthesizedExpression(at) ||
    ts.isAsExpression(at) ||
    ts.isNonNullExpression(at) ||
    ts.isSatisfiesExpression(at) ||
    ts.isTypeAssertionExpression(at)
  ) {
    at = at.expression;
  }
  return at;
}

/** The nearest ancestor that is not a parenthesis or a type assertion, and the node it holds. */
function holder(node: ts.Node): { parent: ts.Node; child: ts.Node } {
  let child = node;
  let parent = node.parent;
  while (
    ts.isParenthesizedExpression(parent) ||
    ts.isAsExpression(parent) ||
    ts.isNonNullExpression(parent) ||
    ts.isSatisfiesExpression(parent) ||
    ts.isTypeAssertionExpression(parent)
  ) {
    child = parent;
    parent = parent.parent;
  }
  return { parent, child };
}

const isFn = (node: ts.Node): node is Fn =>
  ts.isArrowFunction(node) ||
  ts.isFunctionExpression(node) ||
  ts.isFunctionDeclaration(node) ||
  ts.isMethodDeclaration(node) ||
  ts.isConstructorDeclaration(node) ||
  ts.isGetAccessorDeclaration(node) ||
  ts.isSetAccessorDeclaration(node);

const nameOf = (name: ts.PropertyName | ts.BindingName | undefined): string | undefined =>
  name === undefined ? undefined
  : ts.isIdentifier(name) || ts.isStringLiteralLike(name) ? name.text
  : undefined;

/** What one handler reaches: its search writes, and where it declares none owed. */
interface Reach {
  writes: SearchWrite[];
  declared: { at: string; reason: string }[];
}

/** A `catch` that hands the failure on: its block ends in a `throw`. */
function rethrows(clause: ts.CatchClause): boolean {
  const last = clause.block.statements.at(-1);
  return last !== undefined && ts.isThrowStatement(last);
}

export function checkSearchProjection(input: SearchProjectionInput): SearchProjectionVerdict {
  const data01 = cite("DATA-01");
  const data14 = cite("DATA-14");
  const findings: SearchProjectionFinding[] = [];
  const said = new Set<string>();
  /** A finding about the search write itself, which a write on its unit owes, breaks `DATA-14` besides `DATA-01`. */
  const writeRules = ["DATA-01", "DATA-14"];
  const add = (capability: string, kind: SearchProjectionFindingKind, message: string, rules: string[] = ["DATA-01"]): void => {
    if (said.has(`${capability} ${message}`)) return;
    said.add(`${capability} ${message}`);
    findings.push({ capability, kind, rules, message });
  };
  const entries = registryEntries(input.snapshot);
  const searchable = new Set((searchableResourceTypes(input.snapshot) ?? []).map((type) => type.resource_type));
  if (entries === undefined) {
    add("(none)", "not_a_registry", `the snapshot is not a serialized registry, so no write is held to its search write: expected a list of capabilities (${data01}).`);
  }
  const held = (entries ?? [])
    .filter((row) => {
      const effects = Array.isArray(row["side_effects"]) ? (row["side_effects"] as unknown[]) : [];
      return (effects.includes("write") || effects.includes("destructive")) && searchable.has(String(row["resource_type"]));
    })
    .sort((a, b) => (String(a["name"]) < String(b["name"]) ? -1 : 1));
  const heldNames = new Set(held.map((row) => String(row["name"])));

  const notOwed = input.notOwed ?? [];
  const exempt: SearchWriteNotOwed[] = [];
  for (const entry of notOwed) {
    if (typeof entry.reason !== "string" || entry.reason.trim() === "") {
      add(entry.capability, "exemption_refused", `${entry.capability}: its notOwed entry gives no reason; an exemption states why the walk cannot read the search write (${data01}).`);
    } else if (!heldNames.has(entry.capability)) {
      add(
        entry.capability,
        "exemption_refused",
        `${entry.capability}: a notOwed entry names it and the snapshot carries no write of that name on a searchable resource type, so the entry exempts nothing; remove it (${data01}).`,
      );
    } else {
      exempt.push({ capability: entry.capability, reason: entry.reason });
    }
  }
  const exemptNames = new Set(exempt.map((entry) => entry.capability));

  if (held.length > 0) {
    const graph = input.graph ?? moduleGraph(input.files);
    const modules = new Map<string, Module>();

    /** The first declaration `file`'s export `name` leads to that stands for something. */
    const exportOf = (file: string, name: string): Kind => {
      for (const [at, local] of graph.exportOf(file, name, (where, named) => modules.get(where)?.env.has(named) === true)) {
        const found = modules.get(at)?.env.lookup(local) ?? NONE;
        if (found.k !== "none") return found;
      }
      return NONE;
    };

    const memberOf = (base: Kind, name: string): Kind => {
      if (base.k === "ns") return exportOf(base.file, name);
      if (base.k === "ctx") return name === "db" ? { k: "unit" } : NONE;
      if (base.k === "unitObj") return name === "handle" && base.ok ? { k: "unit" } : NONE;
      if (base.k === "obj") {
        for (const property of base.node.properties) {
          if (nameOf(property.name) !== name) continue;
          if (ts.isPropertyAssignment(property)) return kindOf(property.initializer, base.env);
          if (ts.isMethodDeclaration(property)) return { k: "fn", node: property, env: base.env };
          if (ts.isShorthandPropertyAssignment(property)) return base.env.lookup(name);
        }
        return NONE;
      }
      if (base.k === "inst") {
        for (const member of base.node.members) {
          if (nameOf(member.name) !== name) continue;
          if (ts.isMethodDeclaration(member)) return { k: "fn", node: member, env: base.env };
          if (ts.isPropertyDeclaration(member) && member.initializer !== undefined) {
            const value = strip(member.initializer);
            if (ts.isArrowFunction(value) || ts.isFunctionExpression(value)) return { k: "fn", node: value, env: base.env };
          }
        }
      }
      return NONE;
    };

    /** The object literal a function returns, where it returns one. */
    const returned = (fn: Fn): ts.ObjectLiteralExpression | undefined => {
      if (fn.body === undefined) return undefined;
      if (!ts.isBlock(fn.body)) {
        const value = strip(fn.body);
        return ts.isObjectLiteralExpression(value) ? value : undefined;
      }
      for (const statement of fn.body.statements) {
        if (!ts.isReturnStatement(statement) || statement.expression === undefined) continue;
        const value = strip(statement.expression);
        if (ts.isObjectLiteralExpression(value)) return value;
      }
      return undefined;
    };

    const calleeOf = (callee: ts.Expression, env: Env): Kind => {
      const target = strip(callee);
      if (ts.isIdentifier(target)) return env.lookup(target.text);
      if (ts.isPropertyAccessExpression(target)) return memberOf(kindOf(target.expression, env), target.name.text);
      return NONE;
    };

    function kindOf(expression: ts.Expression, env: Env): Kind {
      const node = strip(expression);
      if (ts.isIdentifier(node)) return env.lookup(node.text);
      if (ts.isAwaitExpression(node)) return kindOf(node.expression, env);
      if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) return { k: "fn", node, env };
      if (ts.isClassExpression(node)) return { k: "cls", node, env };
      if (ts.isPropertyAccessExpression(node)) return memberOf(kindOf(node.expression, env), node.name.text);
      if (ts.isObjectLiteralExpression(node)) {
        for (const property of node.properties) {
          if (nameOf(property.name) !== "handle") continue;
          if (ts.isPropertyAssignment(property)) {
            return { k: "unitObj", ok: kindOf(property.initializer, env).k === "unit", handle: property.initializer.getText() };
          }
          if (ts.isShorthandPropertyAssignment(property)) return { k: "unitObj", ok: env.lookup("handle").k === "unit", handle: "handle" };
        }
        return { k: "obj", node, env };
      }
      if (ts.isNewExpression(node)) {
        const made = kindOf(node.expression, env);
        return made.k === "cls" ? { k: "inst", node: made.node, env: made.env } : NONE;
      }
      if (ts.isCallExpression(node)) {
        const target = calleeOf(node.expression, env);
        if (target.k !== "fn") return NONE;
        const literal = returned(target.node);
        if (literal === undefined) return NONE;
        return kindOf(literal, scopeOf(target.node, target.env, node.arguments.map((argument) => kindOf(argument, env))));
      }
      return NONE;
    }

    function bindPattern(pattern: ts.BindingName, source: Kind, env: Env, define: (name: string, kind: Kind) => void): void {
      if (ts.isIdentifier(pattern)) {
        define(pattern.text, source);
        return;
      }
      if (!ts.isObjectBindingPattern(pattern)) {
        for (const element of pattern.elements) if (ts.isBindingElement(element)) bindPattern(element.name, NONE, env, define);
        return;
      }
      for (const element of pattern.elements) {
        const property = nameOf(element.propertyName ?? element.name);
        let kind: Kind = NONE;
        if (property !== undefined && element.dotDotDotToken === undefined) {
          kind = memberOf(source, property);
          // A search write taken off its port by name is still that write.
          if (kind.k === "none" && source.k === "none" && (SEARCH_WRITES as readonly string[]).includes(property)) {
            kind = { k: "member", member: property };
          }
        }
        bindPattern(element.name, kind, env, define);
      }
    }

    /** A function's own scope: its parameters bound to what it was handed, then its declarations in source order. */
    function scopeOf(fn: ts.Node, closure: Env, args: readonly Kind[]): Env {
      const env = new Env(closure);
      const declared = new Set<string>();
      const define = (name: string, kind: Kind): void => {
        // A name bound twice in one function stands for nothing the check can hold.
        env.set(name, declared.has(name) ? NONE : kind);
        declared.add(name);
      };
      if (isFn(fn)) fn.parameters.forEach((parameter, index) => bindPattern(parameter.name, args[index] ?? NONE, env, define));
      const visit = (node: ts.Node): void => {
        if (ts.isFunctionDeclaration(node)) {
          if (node.name !== undefined) define(node.name.text, { k: "fn", node, env });
          return;
        }
        if (ts.isClassDeclaration(node)) {
          if (node.name !== undefined) define(node.name.text, { k: "cls", node, env });
          return;
        }
        if (isFn(node) || ts.isClassExpression(node)) return;
        if (ts.isVariableDeclaration(node)) {
          bindPattern(node.name, node.initializer === undefined ? NONE : kindOf(node.initializer, env), env, define);
        }
        if (
          ts.isBinaryExpression(node) &&
          node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
          node.operatorToken.kind <= ts.SyntaxKind.LastAssignment &&
          ts.isIdentifier(node.left) &&
          declared.has(node.left.text)
        ) {
          define(node.left.text, NONE);
        }
        ts.forEachChild(node, visit);
      };
      const body = isFn(fn) ? fn.body : fn;
      if (body !== undefined) ts.forEachChild(body, visit);
      return env;
    }

    for (const file of graph.files.keys()) {
      const source = graph.source(file) as ts.SourceFile;
      const module: Module = { file, source, env: new Env() };
      modules.set(file, module);
      for (const [name, target] of graph.namespaceOf(file)) module.env.set(name, { k: "ns", file: target });
      for (const [name, [target, exported]] of graph.importOf(file)) module.env.set(name, () => exportOf(target, exported));
      for (const statement of source.statements) {
        if (ts.isFunctionDeclaration(statement) && statement.name !== undefined) {
          module.env.set(statement.name.text, { k: "fn", node: statement, env: module.env });
        } else if (ts.isClassDeclaration(statement) && statement.name !== undefined) {
          module.env.set(statement.name.text, { k: "cls", node: statement, env: module.env });
        } else if (ts.isVariableStatement(statement)) {
          for (const declaration of statement.declarationList.declarations) {
            const initializer = declaration.initializer;
            if (!ts.isIdentifier(declaration.name) || initializer === undefined) continue;
            module.env.set(declaration.name.text, () => kindOf(initializer, module.env));
          }
        }
      }
    }

    /** Whether the failure of the call `node` makes in `fn` reaches `fn`'s caller, or why not. */
    const looseIn = (node: ts.CallExpression, fn: Fn): string | undefined => {
      const { parent, child } = holder(node);
      const awaited = ts.isAwaitExpression(parent);
      const returnedHere = ts.isReturnStatement(parent) || (parent === fn && fn.body === child);
      if (!awaited && !returnedHere) {
        const all = ts.isArrayLiteralExpression(parent) ? parent.parent : undefined;
        if (all !== undefined && ts.isCallExpression(all) && all.expression.getText() === "Promise.all" && all.arguments[0] === parent) {
          return looseIn(all, fn);
        }
        return "it is neither awaited nor returned (a bare statement, void, a chained .catch() or .then()), so its failure does not reach the handler's caller";
      }
      // The swallowing-try scan reads the ancestors in both shapes: an awaited
      // write and a returned one (`return project(...)`) fail alike inside a
      // try whose catch does not rethrow.
      for (let at: ts.Node = parent; at !== fn; at = at.parent) {
        const outer = at.parent;
        if (ts.isTryStatement(outer) && outer.tryBlock === at && outer.catchClause !== undefined && !rethrows(outer.catchClause)) {
          return "it sits in a try whose catch does not end in a throw, so its failure is swallowed";
        }
      }
      return undefined;
    };

    /** The search writes and declarations `fn` makes and reaches. `loose` is why nothing awaits this call of `fn`, where nothing does. */
    const walk = (module: Module, fn: Fn, env: Env, loose: string | undefined, out: Reach, stack: Set<ts.Node>): void => {
      if (fn.body === undefined || stack.has(fn)) return;
      stack.add(fn);
      const visit = (node: ts.Node): void => {
        if (ts.isClassLike(node)) return;
        if (isFn(node)) {
          const owner = node.parent;
          // A function given a name is read where it is called, never where it is written.
          if (
            ts.isFunctionDeclaration(node) ||
            ts.isMethodDeclaration(node) ||
            ts.isVariableDeclaration(owner) ||
            ts.isPropertyAssignment(owner) ||
            ts.isPropertyDeclaration(owner)
          ) {
            return;
          }
          // A callback: awaited only as the mapper of an awaited Promise.all.
          let inner: string | undefined = "it sits in a callback nothing awaits, so its failure does not reach the handler's caller";
          const map = ts.isCallExpression(owner) && ts.isPropertyAccessExpression(owner.expression) && owner.expression.name.text === "map" ? owner : undefined;
          const all = map === undefined ? undefined : holder(map).parent;
          if (map !== undefined && all !== undefined && ts.isCallExpression(all) && all.expression.getText() === "Promise.all" && all.arguments[0] !== undefined && strip(all.arguments[0]) === map) {
            inner = looseIn(all, fn);
          }
          walk(module, node, scopeOf(node, env, []), loose ?? inner, out, stack);
          return;
        }
        if (ts.isCallExpression(node)) {
          const callee = strip(node.expression);
          const named = ts.isIdentifier(callee) ? env.lookup(callee.text) : NONE;
          const member = ts.isPropertyAccessExpression(callee) ? callee.name.text : named.k === "member" ? named.member : undefined;
          const first = node.arguments[0];
          const unit = first === undefined ? NONE : kindOf(first, env);
          const line = (): number => module.source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
          if (member !== undefined && (SEARCH_WRITES as readonly string[]).includes(member) && unit.k === "unitObj") {
            out.writes.push({ member, at: `${module.file}:${String(line())}`, handle: unit.handle, onUnit: unit.ok, loose: loose ?? looseIn(node, fn) });
          } else if (ts.isPropertyAccessExpression(callee) && member === SEARCH_WRITE_NOT_OWED && kindOf(callee.expression, env).k === "ctx") {
            const reason = first === undefined ? "" : ts.isStringLiteralLike(strip(first)) ? (strip(first) as ts.StringLiteralLike).text : first.getText();
            out.declared.push({ at: `${module.file}:${String(line())}`, reason });
          } else {
            const target = calleeOf(node.expression, env);
            if (target.k === "fn") {
              const home = modules.get(target.node.getSourceFile().fileName) ?? module;
              const args = node.arguments.map((argument) => kindOf(argument, env));
              walk(home, target.node, scopeOf(target.node, target.env, args), loose ?? looseIn(node, fn), out, stack);
            }
          }
        }
        ts.forEachChild(node, visit);
      };
      // The body itself: an arrow function's may be the call.
      visit(fn.body);
      stack.delete(fn);
    };

    interface Block {
      module: Module;
      call: ts.CallExpression;
    }
    const blocks = new Map<string, Block[]>();
    for (const { file, call: node } of graph.defineBlocks) {
      const module = modules.get(file) as Module;
      let literal: string | undefined;
      let expression = "<no name>";
      for (const property of (node.arguments[0] as ts.ObjectLiteralExpression).properties) {
        if (!ts.isPropertyAssignment(property) || nameOf(property.name) !== "name") continue;
        if (ts.isStringLiteralLike(property.initializer)) literal = property.initializer.text;
        else expression = property.initializer.getText();
      }
      const key = `${module.file} ${expression}`;
      const constant = graph.constantOf(module.file, expression);
      const names = literal !== undefined ? [literal] : constant !== undefined ? [constant] : input.factories?.[key];
      if (names === undefined) {
        add(
          key,
          "unresolved_name",
          `${key}: this define block's name is neither a string literal nor a string constant, so the capability it defines cannot be held to its search write. Name it, or list the capabilities it declares in factories["${key}"] (${data01}).`,
        );
      }
      for (const name of names ?? []) blocks.set(name, [...(blocks.get(name) ?? []), { module, call: node }]);
    }

    /** The search writes and declarations one `define` block's handler makes and reaches. */
    const reachOf = ({ module, call }: Block): Reach => {
      const enclosing: ts.Node[] = [];
      for (let at: ts.Node = call.parent; !ts.isSourceFile(at); at = at.parent) if (isFn(at)) enclosing.unshift(at);
      let env = module.env;
      for (const outer of enclosing) env = scopeOf(outer, env, []);
      let handler: Kind = NONE;
      for (const property of (call.arguments[0] as ts.ObjectLiteralExpression).properties) {
        if (nameOf(property.name) !== "handler") continue;
        if (ts.isMethodDeclaration(property)) handler = { k: "fn", node: property, env };
        else if (ts.isPropertyAssignment(property)) handler = kindOf(property.initializer, env);
        else if (ts.isShorthandPropertyAssignment(property)) handler = env.lookup("handler");
      }
      const out: Reach = { writes: [], declared: [] };
      if (handler.k === "fn") {
        const home = modules.get(handler.node.getSourceFile().fileName) ?? module;
        walk(home, handler.node, scopeOf(handler.node, handler.env, [NONE, { k: "ctx" }]), undefined, out, new Set());
      }
      return out;
    };

    for (const row of held) {
      const name = String(row["name"]);
      const type = String(row["resource_type"]);
      const destructive = (row["side_effects"] as unknown[]).includes("destructive");
      const defined = blocks.get(name) ?? [];
      if (defined.length === 0) {
        add(
          name,
          "no_define_block",
          `${name}: the snapshot carries it as a write on the searchable resource type ${type} and the source walk found no define block for it; a walk that reads nothing is not a pass (${data01}).`,
        );
        continue;
      }
      if (defined.length > 1) {
        add(
          name,
          "defined_twice",
          `${name}: ${String(defined.length)} define blocks carry this name (${defined.map((block) => block.module.file).join(", ")}), so which handler the snapshot row runs is not readable; each is held on its own (${data01}).`,
        );
      }
      for (const block of defined) {
        const { writes, declared } = reachOf(block);
        for (const write of writes) {
          if (write.loose !== undefined) {
            add(name, "not_awaited", `${name}: ${write.at} calls ${write.member} and ${write.loose}; a write whose search write fails rolls back with it. Await it in the handler (${data14}, ${data01}).`, writeRules);
          }
          if (!write.onUnit) {
            add(
              name,
              "another_unit",
              `${name}: ${write.at} calls ${write.member} with the handle ${write.handle}, which the walk cannot read as the handler's own unit, so the search entry does not commit or roll back with the record. Hand it { handle: ctx.db }, ctx being the handler's context (${data14}, ${data01}).`,
              writeRules,
            );
          }
        }
        if (writes.length > 0 && exemptNames.has(name)) {
          add(
            name,
            "exemption_refused",
            `${name}: a notOwed entry names it and ${writes[0]?.at ?? block.module.file} makes a search write the walk reads, so the entry exempts nothing; remove it (${data01}).`,
          );
        }
        for (const declaration of declared) {
          if (declaration.reason.trim() === "") {
            add(name, "exemption_refused", `${name}: ${declaration.at} calls ctx.${SEARCH_WRITE_NOT_OWED} with no reason; the reason is what its audit row records (${data01}).`);
          }
        }
        const stated = declared.find((declaration) => declaration.reason.trim() !== "");
        if (writes.length === 0 && stated !== undefined) {
          if (exemptNames.has(name)) {
            add(
              name,
              "exemption_refused",
              `${name}: a notOwed entry names it and ${stated.at} declares the search write not owed in the handler, so the entry exempts nothing; remove it (${data01}).`,
            );
          } else {
            exempt.push({ capability: name, reason: stated.reason });
          }
          continue;
        }
        const owed = destructive ? writes.filter((write) => (SEARCH_REMOVALS as readonly string[]).includes(write.member)) : writes;
        if (owed.length > 0 || (writes.length === 0 && exemptNames.has(name))) continue;
        const way =
          `If the run changes nothing searchable, or its record is written by a capability it composes through ctx.invoke, call ctx.${SEARCH_WRITE_NOT_OWED}(reason) in the handler. If the call sits where the walk cannot read it (a helper imported by package name), list it in notOwed with the reason`;
        if (destructive) {
          add(
            name,
            "no_removal",
            `${name} deletes a record of the searchable resource type ${type} and its handler in ${block.module.file} reaches neither markDeleted nor remove on the projection port, so the record's search entry and shared keys outlive it. Await one of them with { handle: ctx.db } inside the handler. ${way} (${data01}, ${data14}).`,
            writeRules,
          );
        } else {
          add(
            name,
            "no_search_write",
            `${name} writes the searchable resource type ${type} and its handler in ${block.module.file} reaches no project, markDeleted or remove on the projection port, so the record and its search entry part ways. Await project with { handle: ctx.db } and the type's entry inside the handler. ${way} (${data01}, ${data14}).`,
            writeRules,
          );
        }
      }
    }
  }

  const capabilities = held.map((row) => String(row["name"]));
  return {
    ok: findings.length === 0,
    capabilities,
    exempt,
    findings,
    report:
      findings.length === 0
        ? `Every write on a searchable resource type (${String(capabilities.length)}) awaits its search write on the handler's own unit` +
          (exempt.length === 0 ? "." : `, but ${exempt.map((entry) => `${entry.capability} (${entry.reason})`).join("; ")}.`)
        : findings.map((finding) => finding.message).join("\n"),
  };
}

export const searchProjectionCheck: Check<{ reach?: Pick<SourceReachOptions, "factories">; searchProjection?: { notOwed?: readonly SearchWriteNotOwed[] } }> = {
  name: "checkSearchProjection",
  enforces: ["DATA-01", "DATA-14"],
  description:
    "A capability that writes a searchable resource type awaits project, markDeleted or remove along its handler's own calls, with the handler's unit as the handle, and one that is destructive awaits markDeleted or remove; every search write on that path is awaited and on that unit; two define blocks of one name fail, and so does a row in scope with none. A handler that reaches ctx.searchWriteNotOwed(reason) and no search write is not held; a notOwed entry exempts a capability whose search write the walk cannot read, with its reason, and is refused where it exempts nothing.",
  run: async (app) => {
    if (app.rows === undefined || !app.hasSource || app.snapshot === undefined) return [];
    const factories = app.own.reach?.factories;
    const notOwed = app.own.searchProjection?.notOwed;
    return checkSearchProjection({
      files: app.source,
      graph: await app.moduleGraph(),
      snapshot: app.registry,
      ...(factories === undefined ? {} : { factories }),
      ...(notOwed === undefined ? {} : { notOwed }),
    }).findings;
  },
};
