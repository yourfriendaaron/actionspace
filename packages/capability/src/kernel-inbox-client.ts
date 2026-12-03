// SECURITY: carries a staged act to the person who confirms it; a post to the wrong place or under the wrong identity is a forged confirmation request, `contracts/security.md` "Security-sensitive paths".
/**
 * The kernel's inbox as an app's `InboxPort` (as-fsy.6): a `POST` of one
 * `InboxItemPost` under the app's kernel-issued service token, never the
 * inbound caller's (`SEC-13`, `IDN-01`). The kernel takes the app from the
 * token's service binding and refuses an item naming another.
 *
 * The kernel's write is idempotent on (app, kind, ref_id), so a repeated
 * post records once and the call retries on no answer, `429` or `5xx`. A
 * kernel that cannot be reached or answers `429` or `5xx` throws
 * `KernelUnreachable`, so the caller fails closed; a refusal of the item
 * itself throws `InboxPostRefused` with the kernel's error code.
 */
import { KernelUnreachable } from "./agent-ports.js";
import type { InboxItemPost, InboxPort } from "./agent-ports.js";
import { DEFAULT_KERNEL_FETCH_TIMEOUT_MS, unreachableStatus } from "./audit-client.js";
import { OutboundCallFailed, fetchWithDeadline } from "./fetch-with-deadline.js";
import type { Logger } from "./ports.js";

/** The kernel's path for an inbox post, below its base URL. */
export const KERNEL_INBOX_POST_PATH = "/v1/inbox/items";

export interface KernelInboxConfig {
  /** The kernel's inbox route: its base URL and `KERNEL_INBOX_POST_PATH`. */
  endpoint: string;
  /** Called per post because the token is short-lived (`JWT-05`). */
  serviceToken: () => Promise<string>;
  /** The call's budget in milliseconds, its retry included. Default 10 s. */
  timeoutMs?: number;
  /** Writes `outbound_call_failed` per failed attempt, target `kernel_inbox` (`ARCH-21b`). */
  logger: Logger;
  fetch?: typeof globalThis.fetch;
}

/** The kernel refused the item itself: a confirmer who may not confirm, an app that is not the caller's, a bad shape. */
export class InboxPostRefused extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(`The kernel refused the inbox item: status ${String(status)}, code ${code}.`);
    this.name = "InboxPostRefused";
  }
}

export function createKernelInboxClient(config: KernelInboxConfig): InboxPort {
  const doFetch = config.fetch ?? globalThis.fetch;
  const timeoutMs = config.timeoutMs ?? DEFAULT_KERNEL_FETCH_TIMEOUT_MS;
  return {
    async post(item: InboxItemPost): Promise<{ inbox_item_id: string }> {
      let token: string;
      try {
        token = await config.serviceToken();
      } catch (cause) {
        throw new KernelUnreachable("inbox", cause);
      }
      let response: Response;
      try {
        response = await fetchWithDeadline(config.endpoint, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json",
            authorization: `Bearer ${token}`,
            "x-correlation-id": item.correlation_id,
          },
          body: JSON.stringify({ ...item, deadline: item.deadline.toISOString() }),
          deadlineMs: timeoutMs,
          // Idempotent on (app, kind, ref_id) at the kernel.
          retry: { methods: "all" },
          target: "kernel_inbox",
          correlationId: item.correlation_id,
          fetch: doFetch,
          logger: config.logger,
        });
      } catch (error) {
        if (error instanceof OutboundCallFailed) throw new KernelUnreachable("inbox", error);
        throw error;
      }
      if (unreachableStatus(response.status)) {
        await response.body?.cancel().catch(() => undefined);
        throw new KernelUnreachable("inbox");
      }
      const body: unknown = await response.json().catch(() => undefined);
      if (!response.ok) {
        // `SEC-05`: the code only, never the detail.
        const code = typeof body === "object" && body !== null ? (body as { code?: unknown }).code : undefined;
        throw new InboxPostRefused(response.status, typeof code === "string" ? code : "unknown");
      }
      const id = typeof body === "object" && body !== null ? (body as { inbox_item_id?: unknown }).inbox_item_id : undefined;
      if (typeof id !== "string" || id === "") throw new KernelUnreachable("inbox");
      return { inbox_item_id: id };
    },
  };
}
