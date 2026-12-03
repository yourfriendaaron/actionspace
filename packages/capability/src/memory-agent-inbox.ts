/**
 * An in-memory `InboxPort` for tests: posts are kept in order, idempotent on
 * (app, kind, ref_id) as the kernel's are. `unreachable` makes every post
 * throw `KernelUnreachable`, so a test can prove its caller fails closed.
 */
import { KernelUnreachable } from "./agent-ports.js";
import type { InboxItemPost, InboxPort } from "./agent-ports.js";

export interface MemoryInboxPort extends InboxPort {
  /** Each distinct item, first post kept, in the order posted. */
  readonly items: readonly (InboxItemPost & { readonly inbox_item_id: string })[];
  /** Every call, repeats included. */
  readonly calls: number;
  /** While true, every post throws `KernelUnreachable`. */
  unreachable: boolean;
}

export function createMemoryInboxPort(): MemoryInboxPort {
  const items: (InboxItemPost & { inbox_item_id: string })[] = [];
  let calls = 0;
  const port: MemoryInboxPort = {
    get items() {
      return items;
    },
    get calls() {
      return calls;
    },
    unreachable: false,
    async post(item: InboxItemPost): Promise<{ inbox_item_id: string }> {
      calls += 1;
      if (port.unreachable) throw new KernelUnreachable("inbox");
      const held = items.find(
        (one) => one.app === item.app && one.kind === item.kind && one.ref_id === item.ref_id,
      );
      if (held !== undefined) return { inbox_item_id: held.inbox_item_id };
      const inbox_item_id = `ibx_memory_${String(items.length + 1)}`;
      items.push({ ...item, inbox_item_id });
      return { inbox_item_id };
    },
  };
  return port;
}
