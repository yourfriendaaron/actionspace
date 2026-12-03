// SECURITY: the kill switch's read path (`AUTHZ-08`); `contracts/security.md` "Security-sensitive paths".
/**
 * The freeze gate: how the pipeline reads a capability's kill switch
 * (`AUTHZ-08`). Where the store reads every switch at once (`readAll`), the
 * gate reads the whole answer once per time to live and answers each name
 * from it; a name the answer leaves out, and every name of a store without
 * `readAll`, is read on its own. Each answer is cached for the policy's time
 * to live and dated by the start of its read; concurrent misses share one
 * read; a read is bounded by the same time to live and a failed one is held
 * for one, so a hanging kernel costs one bounded wait per time to live. It
 * answers whether the switch is on and whether the answer is too old to run
 * blind on; the pipeline decides what to refuse.
 */

import type { CapabilityRuntimePorts, FreezeCachePolicy } from "./ports.js";

/** `AUTHZ-08`'s ceilings; a looser policy is refused at construction. */
export const DEFAULT_FREEZE_CACHE: FreezeCachePolicy = {
  ttl_seconds: 5,
  stale_after_seconds: 60,
};

/** `Infinity` or `NaN` would silently disable the staleness refusal. */
function assertFreezeCachePolicy(policy: FreezeCachePolicy): void {
  const { ttl_seconds: ttl, stale_after_seconds: stale } = policy;
  const finitePositive = (n: number): boolean => Number.isFinite(n) && n > 0;
  if (!finitePositive(ttl) || ttl > 5) {
    throw new Error(
      `The freeze cache time to live must be finite, positive and at most 5 ` +
        `seconds (AUTHZ-08); got ${String(ttl)}.`,
    );
  }
  if (!finitePositive(stale) || stale > 60) {
    throw new Error(
      `The freeze cache staleness bound must be finite, positive and at most ` +
        `60 seconds (AUTHZ-08); got ${String(stale)}.`,
    );
  }
}

/** One read of the switch: on or off, and whether the answer is past the staleness bound. */
export interface FreezeReading {
  frozen: boolean;
  /** Never read is infinitely stale; a cached `true` keeps refusing while unreachable. */
  stale: boolean;
}

export interface FreezeGate {
  read(capability: string, correlationId: string): Promise<FreezeReading>;
}

interface Answer {
  frozen: boolean;
  at_ms: number;
}

/** The names the last whole read answered for, and when it started; empty when the store answered per name only. */
interface Covered {
  names: ReadonlySet<string>;
  at_ms: number;
}

export function freezeGate(
  ports: Pick<CapabilityRuntimePorts, "freeze" | "now" | "logger">,
  policy: FreezeCachePolicy = DEFAULT_FREEZE_CACHE,
): FreezeGate {
  assertFreezeCachePolicy(policy);
  const ttlMs = policy.ttl_seconds * 1000;
  // Here, not behind the port: the staleness refusal needs the answer's age.
  const cache = new Map<string, Answer>();
  const inflight = new Map<string, Promise<Answer | undefined>>();
  const failedAt = new Map<string, number>();
  let covered: Covered | undefined;
  let wholeInflight: Promise<Covered | undefined> | undefined;
  let wholeFailedAt: number | undefined;

  /** The read, bounded by the time to live: a hang rejects like any failure. */
  const bounded = <T>(read: () => Promise<T>): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([
      Promise.resolve().then(read),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("freeze read exceeded its bound")), ttlMs);
      }),
    ]).finally(() => {
      if (timer !== undefined) clearTimeout(timer);
    });
  };

  // Not rethrown: only what may not run blind is refused (`AUTHZ-08`, `SEC-05`).
  /** One name's own read failed: the line names that name. */
  const logFailure = (name: string, correlationId: string): void => {
    ports.logger.internal("freeze_read_failed", { capability: name, correlation_id: correlationId });
  };

  /**
   * The whole read failed, which is every capability's failure at once: the
   * line names the whole read and no one capability, since the caller that
   * happened to trigger it is not the one that failed.
   */
  const logWholeFailure = (correlationId: string): void => {
    ports.logger.internal("freeze_whole_read_failed", { correlation_id: correlationId });
  };

  const readOne = (name: string, correlationId: string): Promise<Answer | undefined> => {
    const shared = inflight.get(name);
    if (shared !== undefined) return shared;
    const startedMs = ports.now().getTime();
    const read = bounded(() => ports.freeze.isFrozen(name))
      .then((frozen) => {
        const answer = { frozen, at_ms: startedMs };
        cache.set(name, answer);
        failedAt.delete(name);
        return answer;
      })
      .catch(() => {
        failedAt.set(name, ports.now().getTime());
        logFailure(name, correlationId);
        return undefined;
      })
      .finally(() => {
        inflight.delete(name);
      });
    inflight.set(name, read);
    return read;
  };

  const readWhole = (
    readAll: () => Promise<ReadonlyMap<string, boolean> | undefined>,
    correlationId: string,
  ): Promise<Covered | undefined> => {
    if (wholeInflight !== undefined) return wholeInflight;
    const startedMs = ports.now().getTime();
    const read = bounded(readAll)
      .then((answers) => {
        const names = new Set<string>();
        for (const [each, frozen] of answers ?? []) {
          cache.set(each, { frozen, at_ms: startedMs });
          failedAt.delete(each);
          names.add(each);
        }
        covered = { names, at_ms: startedMs };
        wholeFailedAt = undefined;
        return covered;
      })
      .catch(() => {
        wholeFailedAt = ports.now().getTime();
        logWholeFailure(correlationId);
        return undefined;
      })
      .finally(() => {
        wholeInflight = undefined;
      });
    wholeInflight = read;
    return read;
  };

  /**
   * Whether the whole read answers `name`: `answered` from its cache,
   * `held` while a failed one is held (the last answer stands, read or not),
   * `alone` for a name it leaves out, which is read on its own.
   */
  const fromWhole = async (name: string, correlationId: string): Promise<"answered" | "held" | "alone"> => {
    const readAll = ports.freeze.readAll?.bind(ports.freeze);
    if (readAll === undefined) return "alone";
    const nowMs = ports.now().getTime();
    if (wholeFailedAt !== undefined && nowMs - wholeFailedAt < ttlMs) return "held";
    const fresh = covered !== undefined && nowMs - covered.at_ms <= ttlMs ? covered : await readWhole(readAll, correlationId);
    if (fresh === undefined) return "held";
    return fresh.names.has(name) ? "answered" : "alone";
  };

  const reading = (last: Answer | undefined): FreezeReading => {
    if (last === undefined) return { frozen: false, stale: true };
    const ageSeconds = Math.max(0, (ports.now().getTime() - last.at_ms) / 1000);
    return { frozen: last.frozen, stale: ageSeconds > policy.stale_after_seconds };
  };

  return {
    read: async (name, correlationId) => {
      if ((await fromWhole(name, correlationId)) !== "alone") return reading(cache.get(name));
      const nowMs = ports.now().getTime();
      const held = cache.get(name);
      const failed = failedAt.get(name);
      const fresh = held !== undefined && nowMs - held.at_ms <= ttlMs;
      const failedRecently = failed !== undefined && nowMs - failed < ttlMs;
      const answer = fresh || failedRecently ? held : await readOne(name, correlationId);
      return reading(answer ?? cache.get(name));
    },
  };
}
