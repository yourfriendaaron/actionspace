/**
 * `@yourfriendaaron/design-system/testing`: the render-cost probe a test uses
 * to prove a keystroke renders only its field, with `fieldLabelled` and
 * `typeInto` to find the field and type into it (`DSN-19`,
 * `templates/ui-render-cost.test.tsx`, `./fields.ts`); and
 * `measureFirstLoad`, which builds an app and reads its first-load
 * JavaScript from the built files, over `firstLoad` and `htmlEntries`
 * (`DSN-28`, `templates/ui-bundle.test.ts`, `./measure.ts`, `./bundle.ts`);
 * and `holdAnimation`, which holds an element `usePresence` moves in its
 * leaving or entering state in a test DOM with no `getAnimations` until the
 * test finishes it (`DSN-22`, `./animations.ts`).
 *
 * The probe stands in for React DevTools: it installs the global hook React
 * looks for when `react-dom/client` loads and reads every committed tree.
 * Call it before anything imports `react-dom/client` (Carbon included), so
 * import the app with a dynamic `import()` after the probe exists. A probe
 * created after React loaded sees no commit, and its test fails on the
 * `commits` count rather than passing on silence.
 *
 * A component counts as rendered in a commit when React ran it: a function,
 * class, `forwardRef` or `memo` fiber carrying React's PerformedWork flag. A
 * hookless component re-rendered only by new props counts; a memo or a child
 * that bailed out does not. A subtree React did not visit (its child pointer
 * unchanged from the previous commit) is skipped, because its fibers still
 * carry the flags of the commit that last rendered them.
 */

export { firstLoad, htmlEntries } from "./bundle.js";
export type { FirstLoad, FirstLoadOptions } from "./bundle.js";
export { measureFirstLoad } from "./measure.js";
export type { FirstLoadMeasure, MeasureFirstLoadOptions } from "./measure.js";
export { fieldLabelled, typeInto } from "./fields.js";
export type { TextField } from "./fields.js";
export { holdAnimation } from "./animations.js";
export type { HeldAnimation } from "./animations.js";

/** React's work tags for components a person writes. */
const FUNCTION_COMPONENT = 0;
const CLASS_COMPONENT = 1;
const FORWARD_REF = 11;
const MEMO_COMPONENT = 14;
const SIMPLE_MEMO_COMPONENT = 15;
const COMPONENT_TAGS = new Set([
  FUNCTION_COMPONENT,
  CLASS_COMPONENT,
  FORWARD_REF,
  MEMO_COMPONENT,
  SIMPLE_MEMO_COMPONENT,
]);
/** React's flag for a fiber whose component ran in this render. */
const PERFORMED_WORK = 1;

/** The slice of a fiber the probe reads. */
interface Fiber {
  readonly tag: number;
  readonly flags: number;
  readonly type: unknown;
  readonly child: Fiber | null;
  readonly sibling: Fiber | null;
  readonly alternate: Fiber | null;
}

interface FiberRoot {
  readonly current: Fiber;
}

type CommitListener = (root: FiberRoot) => void;

/** The hook React's renderer injects into; the fields `react-dom` 19 reads. */
interface DevtoolsHook {
  supportsFiber: boolean;
  isDisabled?: boolean;
  renderers: Map<number, unknown>;
  inject(internals: unknown): number;
  checkDCE(): void;
  onCommitFiberRoot(rendererId: number, root: FiberRoot, ...rest: unknown[]): void;
  onCommitFiberUnmount(...args: unknown[]): void;
  onPostCommitFiberRoot(...args: unknown[]): void;
  onScheduleFiberRoot(...args: unknown[]): void;
}

const HOOK_KEY = "__REACT_DEVTOOLS_GLOBAL_HOOK__";
const PROBE_MARK = Symbol.for("@yourfriendaaron/design-system/render-cost-probe");

interface ProbeHook extends DevtoolsHook {
  readonly [PROBE_MARK]: Set<CommitListener>;
}

/**
 * The probe's hook, installed once per realm. A hook already present that is
 * not the probe's (the DevTools extension) keeps working: the probe wraps its
 * commit callback.
 */
function probeListeners(): Set<CommitListener> {
  const scope = globalThis as unknown as Record<string, unknown>;
  const present = scope[HOOK_KEY] as Partial<ProbeHook> | undefined;
  const existing = present?.[PROBE_MARK];
  if (existing !== undefined) return existing;

  const listeners = new Set<CommitListener>();
  if (present !== undefined) {
    const original = present.onCommitFiberRoot?.bind(present);
    present.onCommitFiberRoot = (rendererId, root, ...rest) => {
      original?.(rendererId, root, ...rest);
      for (const listener of listeners) listener(root);
    };
    Object.defineProperty(present, PROBE_MARK, { value: listeners });
    return listeners;
  }

  let nextId = 1;
  const hook: ProbeHook = {
    [PROBE_MARK]: listeners,
    supportsFiber: true,
    renderers: new Map(),
    inject(internals) {
      const id = nextId++;
      hook.renderers.set(id, internals);
      return id;
    },
    checkDCE() {},
    onCommitFiberRoot(_rendererId, root) {
      for (const listener of listeners) listener(root);
    },
    onCommitFiberUnmount() {},
    onPostCommitFiberRoot() {},
    onScheduleFiberRoot() {},
  };
  scope[HOOK_KEY] = hook;
  return listeners;
}

function nameOf(fiber: Fiber): string | undefined {
  const type = fiber.type as
    | { displayName?: unknown; name?: unknown; render?: { displayName?: unknown; name?: unknown }; type?: unknown }
    | undefined;
  if (type === undefined || type === null) return undefined;
  const named = (value: unknown): string | undefined =>
    typeof value === "string" && value !== "" ? value : undefined;
  const own = named(type.displayName) ?? named(type.name);
  if (own !== undefined) return own;
  if (fiber.tag === FORWARD_REF) return named(type.render?.displayName) ?? named(type.render?.name);
  if (fiber.tag === MEMO_COMPONENT) {
    const inner = type.type as { displayName?: unknown; name?: unknown } | undefined;
    return named(inner?.displayName) ?? named(inner?.name);
  }
  return undefined;
}

/** Calls `visit` on every fiber React reached in the commit that made `root` current. */
function walkRendered(root: FiberRoot, visit: (fiber: Fiber) => void): void {
  const stack: Fiber[] = [root.current];
  while (stack.length > 0) {
    const fiber = stack.pop() as Fiber;
    visit(fiber);
    if (fiber.sibling !== null) stack.push(fiber.sibling);
    const child = fiber.child;
    // A child list the previous commit already held was not rendered again.
    if (child !== null && (fiber.alternate === null || fiber.alternate.child !== child)) stack.push(child);
  }
}

export interface RenderCostProbeOptions {
  /** Component names (`displayName`, else the function's name) to count. */
  watch: readonly string[];
}

export interface RenderCostProbe {
  /** Renders per watched name since the probe started or was last cleared; a name never rendered is absent. */
  readonly renders: ReadonlyMap<string, number>;
  /** Commits React made since the probe started or was last cleared. */
  readonly commits: number;
  /** Forgets every count, so the next act is measured alone. */
  clear(): void;
  /** Stops counting. */
  dispose(): void;
}

/** Counts renders of the watched components, per commit, until disposed. */
export function renderCostProbe(options: RenderCostProbeOptions): RenderCostProbe {
  const watched = new Set(options.watch);
  const renders = new Map<string, number>();
  let commits = 0;
  const listeners = probeListeners();

  const listener: CommitListener = (root) => {
    commits += 1;
    walkRendered(root, (fiber) => {
      if (!COMPONENT_TAGS.has(fiber.tag) || (fiber.flags & PERFORMED_WORK) !== PERFORMED_WORK) return;
      const name = nameOf(fiber);
      if (name === undefined || !watched.has(name)) return;
      renders.set(name, (renders.get(name) ?? 0) + 1);
    });
  };
  listeners.add(listener);

  return {
    renders,
    get commits() {
      return commits;
    },
    clear() {
      renders.clear();
      commits = 0;
    },
    dispose() {
      listeners.delete(listener);
    },
  };
}
