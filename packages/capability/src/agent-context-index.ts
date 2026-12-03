/**
 * The context index reader for an app's own agent (`contracts/mcp.md` "The
 * app's own agent"): at context assembly, one list capability is read beside
 * the page the user has open, so an ask about a likely target that is not on
 * that page stages from the first model call instead of spending a lookup
 * round.
 *
 * - **The same read, the same authority.** `invoke` is the turn's own
 *   pipeline call (`ctx.invoke`) under the user's original authority
 *   (`CAP-02`, `SEC-21`): the capability's own scope check, rate limit and
 *   audit row. The reader builds no client and stores nothing.
 * - **All or nothing.** Rows come back only when the whole window fits the one
 *   page read. A read that is not offered, is refused, fails, outruns its wait
 *   or holds more than its page gives no rows at all, because an index that
 *   silently ends early lets the model say an item does not exist.
 * - **Never in the turn's way.** It never rejects. The outcome is the
 *   fallback, a fixed code the caller logs on `agent_context_assembled` as
 *   `index_outcome` with `index_rows` (`OBS-05j`, `OBS-06`); never content.
 * - **The renderer is the app's.** It sorts the rows one way and formats every
 *   value one way, since the index sits in the cached prefix and the same rows
 *   must render the same bytes. Text other people wrote leaves through
 *   `wrapExternal` (`SEC-08`).
 */

/** Why the index is or is not in the prefix: a code for the log. */
export type ContextIndexOutcome =
  | "included"
  | "not_offered"
  | "refused"
  | "failed"
  | "slow"
  | "incomplete";

export interface ContextIndexRead<Item = unknown> {
  readonly outcome: ContextIndexOutcome;
  /** The page's rows, present only when the outcome is `included`. */
  readonly items?: readonly Item[];
}

export interface ContextIndexArgs<C, Item = unknown> {
  /**
   * The list capability as the registry holds it, or null when this turn is
   * not offered it: the caller decides that by the same admission every tool
   * call passes.
   */
  readonly capability: C | null;
  /** The turn's own `ctx.invoke`. */
  readonly invoke: (capability: C, input: unknown) => Promise<unknown>;
  /** The list input covering the window, at the page size that must hold it. */
  readonly input: unknown;
  /** How long the first model call waits for the read. */
  readonly waitMs: number;
  /**
   * Whether the page leaves part of the window unread. The default reads the
   * two `API-10` shapes: `listOutput`'s `total_items` above `items.length`, or
   * `searchOutput`'s `more`. It fails closed: a page carrying neither is
   * incomplete. A list paged another way passes its own.
   */
  readonly incomplete?: (output: { readonly items: readonly Item[] } & Record<string, unknown>) => boolean;
}

function pageIsShort(output: { readonly items: readonly unknown[] } & Record<string, unknown>): boolean {
  const total = output["total_items"];
  if (typeof total === "number") return total > output.items.length;
  const more = output["more"];
  if (typeof more === "boolean") return more;
  return true;
}

/** A refusal is a `DomainError` below 500; a 5xx is a failure (`ERR-03`). */
function isRefusal(err: unknown): boolean {
  if (err === null || typeof err !== "object") return false;
  const { code, status } = err as { code?: unknown; status?: unknown };
  return typeof code === "string" && typeof status === "number" && status >= 400 && status < 500;
}

/** Reads the index. Never rejects: whatever stops the read is the outcome. */
export async function readContextIndex<C, Item = unknown>(
  args: ContextIndexArgs<C, Item>,
): Promise<ContextIndexRead<Item>> {
  const capability = args.capability;
  if (capability === null) return { outcome: "not_offered" };
  const incomplete = args.incomplete ?? pageIsShort;
  let read: Promise<ContextIndexRead<Item>>;
  try {
    read = args.invoke(capability, args.input).then(
      (output): ContextIndexRead<Item> => {
        if (output === null || typeof output !== "object") return { outcome: "failed" };
        const page = output as { items?: unknown } & Record<string, unknown>;
        if (!Array.isArray(page.items)) return { outcome: "failed" };
        const items = page.items as readonly Item[];
        if (incomplete({ ...page, items })) return { outcome: "incomplete" };
        return { outcome: "included", items };
      },
      (err: unknown): ContextIndexRead<Item> => ({ outcome: isRefusal(err) ? "refused" : "failed" }),
    );
  } catch (err) {
    // The outcome is the fallback; the caller logs it on `agent_context_assembled` (`OBS-06`).
    return { outcome: isRefusal(err) ? "refused" : "failed" };
  }
  // A predicate that throws is a failed read, not a rejected assembly.
  const settled = read.catch((): ContextIndexRead<Item> => ({ outcome: "failed" }));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const slow = new Promise<ContextIndexRead<Item>>((resolve) => {
    timer = setTimeout(() => resolve({ outcome: "slow" }), Math.max(0, args.waitMs));
  });
  try {
    return await Promise.race([settled, slow]);
  } finally {
    clearTimeout(timer);
  }
}
